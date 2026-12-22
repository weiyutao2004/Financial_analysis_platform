import asyncio
import csv
import io
import json
import logging
import os
import secrets
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from urllib.parse import urlsplit
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile

from fastapi import (
    FastAPI,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from . import (
    accounts,
    archive,
    arena,
    automation,
    backtest,
    etf,
    etf_paper,
    fund_rates,
    home,
    maintenance,
    onshore,
    quality,
    research_api,
    spot,
    store,
    studio,
    training,
)
from .admin import refresh_lock
from .admin import router as admin_router
from .analytics import Bond, Book, Carry, analyze, carry, model_bonds, price
from .lab import router as lab_router
from .live import Feed
from .live import router as live_router
from .sync import SourcesUnavailable, sync

# BOND_USERS is an explicit compatibility option for local API clients only.
users = json.loads(os.getenv("BOND_USERS", "{}")) if not accounts.PUBLIC else {}


async def expire_sessions():
    while True:
        await asyncio.sleep(30)
        accounts.cleanup()
        try:
            await asyncio.to_thread(accounts.purge, app.state.feed)
        except Exception:
            logging.getLogger(__name__).exception(
                "Account cleanup failed. Retrying on next sweep."
            )


@asynccontextmanager
async def lifespan(app):
    store.schema.create_all(store.engine)
    if accounts.PUBLIC:
        accounts.setup()
    app.state.feed = Feed()
    app.state.archive = archive.Downloader()
    accounts.purge(app.state.feed)
    app.state.maintenance = maintenance.Worker(app.state.feed, app.state.archive)
    app.state.dashboard = home.Dashboard(app.state.feed, app.state.maintenance)
    app.state.feed.start()
    app.state.maintenance.start()
    app.state.etf = etf.Worker()
    app.state.etf.start()
    app.state.experiments = research_api.Worker()
    app.state.experiments.start()
    app.state.studio = studio.Worker()
    app.state.studio.start()
    sweep = asyncio.create_task(expire_sessions())
    try:
        yield
    finally:
        sweep.cancel()
        await asyncio.gather(sweep, return_exceptions=True)
        await app.state.studio.stop()
        await app.state.experiments.stop()
        await app.state.etf.stop()
        await app.state.dashboard.stop()
        await app.state.maintenance.stop()
        await app.state.archive.stop()
        await app.state.feed.stop()
        for token in list(accounts.sessions):
            accounts.forget(token)
        store.engine.dispose()


app = FastAPI(
    title="衡川研究", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
)
app.add_middleware(GZipMiddleware, minimum_size=1500)


@app.exception_handler(RequestValidationError)
async def invalid(request, exc):
    # Do not reflect request bodies (passwords, uploaded files or API keys).
    return JSONResponse({"detail": "参数格式有误，请检查输入"}, 422)


def identity(request):
    import base64

    if accounts.PUBLIC or not users:
        return None
    try:
        scheme, encoded = request.headers.get("authorization", "").split()
        user, pwd = base64.b64decode(encoded, validate=True).decode().split(":", 1)
        if (
            scheme.lower() == "basic"
            and pwd
            and secrets.compare_digest(users[user]["password"].encode(), pwd.encode())
            and not accounts.claimed(user)
        ):
            return user
    except (ValueError, KeyError, UnicodeError):
        pass
    return None


def same_site(request):
    try:
        origin = urlsplit(request.headers.get("origin", ""))
        return (
            origin.scheme in (("https",) if accounts.PUBLIC else ("http", "https"))
            and origin.netloc.lower() == request.headers.get("host", "").lower()
        )
    except ValueError:
        return False


def authorize(request):
    path = request.scope["path"].rstrip("/")
    if not path.startswith("/api/"):
        return
    write = request.method not in ("GET", "HEAD")
    if write and (
        request.headers.get("X-Bond-Desk") != "1"
        or ("origin" in request.headers and not same_site(request))
    ):
        return 403, "请求来源无效"
    if path in ("/api/session", "/api/login"):
        return
    token = research_api.read_auth(request)
    if token is not None:
        return None if token is True else token
    item = accounts.identify(request)
    admin = path.startswith("/api/admin/") or path == "/api/refresh"
    if item:
        if request.headers.get("X-Workspace") != item["id"]:
            return 401, "登录状态已变更，请刷新页面"
        if admin and item["role"] == "user":
            return 403, "仅管理员可操作"
        if (
            item["role"] == "admin"
            and not admin
            and not path.startswith("/api/studio/")
            and path
            not in (
                "/api/market",
                "/api/market/latest",
                "/api/studio",
                "/api/research/v1/datasets",
                "/api/session/check",
                "/api/logout",
                "/api/preferences",
                "/api/password",
            )
        ):
            return 403, "请使用个人工作区"
        request.state.user = item["uid"]
        request.state.model_scope = item["scope"]
        request.state.server_ai = not accounts.PUBLIC and item["role"] == "both"
    else:
        user = identity(request)
        if user is None:
            return 401, "请登录"
        cfg = users[user]
        if (
            admin
            or path.startswith(
                (
                    "/api/research/v1/",
                    "/api/etf-paper",
                    "/api/studio",
                    "/api/automation",
                )
            )
            or path in ("/api/close-account", "/api/resume")
            or path in ("/api/preferences", "/api/password", "/api/logout")
            or (
                write
                and cfg.get("readonly")
                and (
                    path in ("/api/book", "/api/training", "/api/arena")
                    or path.startswith(
                        ("/api/lab/", "/api/live/", "/api/training/", "/api/arena/")
                    )
                )
            )
        ):
            return 403, "此账号没有操作权限"
        request.state.user = user
        request.state.model_scope = user
        request.state.server_ai = bool(cfg.get("server_ai"))


@app.middleware("http")
async def access(request: Request, call_next):
    error = authorize(request)
    path = request.scope["path"].rstrip("/")
    uid = getattr(request.state, "user", None)
    writing = False
    if uid and not error:
        feed = request.app.state.feed
        with accounts.lock:
            if isinstance(request.state.model_scope, tuple) and not accounts.identify(
                request
            ):
                error = 401, "请登录"
            elif uid in feed.ledger.frozen and path not in (
                "/api/resume",
                "/api/close-account",
                "/api/logout",
                "/api/session/check",
                "/api/password",
            ):
                error = 403, "请先恢复个人账本"
            elif request.method not in ("GET", "HEAD") and path != "/api/close-account":
                accounts.writing[uid] = accounts.writing.get(uid, 0) + 1
                writing = True
    try:
        response = (
            JSONResponse({"detail": error[1]}, error[0])
            if error
            else await call_next(request)
        )
    finally:
        if writing:
            with accounts.lock:
                accounts.writing[uid] -= 1
                if not accounts.writing[uid]:
                    del accounts.writing[uid]
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    if request.url.path.startswith("/api"):
        response.headers["Cache-Control"] = "no-store"
    return response


app.include_router(accounts.router)
app.include_router(training.router)
app.include_router(archive.router)
app.include_router(maintenance.router)
app.include_router(arena.router)
app.include_router(admin_router)
app.include_router(etf.router)
app.include_router(research_api.router)
app.include_router(research_api.admin)
app.include_router(etf_paper.router)
app.include_router(studio.router)
app.include_router(automation.router)


def quotation(fn, *args):
    try:
        return fn(*args)
    except (RuntimeError, ValueError, OverflowError) as exc:
        raise HTTPException(422, "计算失败，请检查债券日期、价格及收益率范围") from exc


@app.get("/api/market/latest")
def latest_market():
    versions = store.versions()
    return {
        "id": versions[0]["id"] if versions else None,
        "today": str(datetime.now(UTC).date()),
    }


@app.get("/api/home/quotes")
async def home_quotes(request: Request):
    # Same shared read-only projection and permissions as the home WebSocket.
    message, _ = await request.app.state.dashboard.message(None)
    return message


@app.get("/api/market")
def market(snapshot: int | None = None):
    data = store.market(snapshot)
    if data is None:
        raise HTTPException(404, "尚无行情，请先同步数据")
    versions = store.versions()
    audit_day = (
        datetime.now(UTC).date()
        if versions and data["id"] == versions[0]["id"]
        else datetime.fromisoformat(data["asof"]).date()
    )
    extended = onshore.extended_funds(data)
    return dict(
        **data,
        versions=versions,
        quality=quality.audit(data, audit_day),
        domesticHistory=extended,
        fundYields=fund_rates.catalog(data.get("research", {}), extended),
        models=quotation(analyze, model_bonds(data), 0)["rows"],
    )


@app.post("/api/refresh")
def refresh():
    if not refresh_lock.acquire(blocking=False):
        raise HTTPException(409, "正在同步行情")
    try:
        data = sync()
        return {"id": data["id"]}
    except SourcesUnavailable as exc:
        raise HTTPException(503, str(exc)) from None
    finally:
        refresh_lock.release()


@app.post("/api/price")
def price_one(item: Bond):
    return quotation(price, item)


@app.get("/api/book")
def book(request: Request):
    return store.read_book(request.state.user)


@app.put("/api/book")
def update_book(request: Request, book: Book):
    quotation(analyze, book.bonds, 0)
    if not store.save_book(
        request.state.user,
        book.version,
        book.model_dump(mode="json", exclude={"version"}),
    ):
        raise HTTPException(409, "持仓已在其他窗口更新，请刷新后重试")
    return {"version": book.version + 1}


@app.post("/api/risk")
def risk(book: Book, shock: float = Query(20, ge=-500, le=500, allow_inf_nan=False)):
    return quotation(analyze, book.bonds, shock)


@app.post("/api/carry")
def fx(params: Carry, snapshot: int):
    data = store.market(snapshot)
    if not data:
        raise HTTPException(404, "快照不存在")
    return carry(params, data["history"])


@app.post("/api/research/import")
def research_import(files: backtest.Files):
    try:
        result = backtest.imports(files, datetime.now(UTC).date())
        return result | {"fundYields": fund_rates.catalog(result)}
    except (ValueError, csv.Error, OverflowError) as exc:
        raise HTTPException(422, "导入失败 · " + str(exc)[:120]) from exc


@app.post("/api/spot")
def spot_backtest(params: spot.Settings, snapshot: int):
    data = store.market(snapshot)
    if not data:
        raise HTTPException(404, "快照不存在")
    try:
        cutoff = min(
            datetime.now(UTC).date(), datetime.fromisoformat(data["asof"]).date()
        )
        return spot.simulate(params, data, cutoff)
    except (ValueError, csv.Error, OverflowError) as exc:
        raise HTTPException(422, str(exc)[:120]) from exc


@app.post("/api/backtest")
def simulate(params: backtest.Settings, snapshot: int):
    data = store.market(snapshot)
    if not data:
        raise HTTPException(404, "快照不存在")
    try:
        research = data.get("research", {"funds": {}, "contracts": {}})
        return backtest.simulate(params, research, datetime.now(UTC).date())
    except (ValueError, csv.Error, OverflowError) as exc:
        raise HTTPException(422, str(exc)[:120]) from exc


@app.post("/api/import")
async def import_bonds(request: Request):
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > 2_000_000:
            raise HTTPException(413, "文件超过 2 MB")
    try:
        if buf.startswith(b"PK"):
            with ZipFile(io.BytesIO(buf)) as z:
                if sum(i.file_size for i in z.infolist()) > 12_000_000:
                    raise ValueError()
            wb = load_workbook(io.BytesIO(buf), read_only=True, data_only=True)
            sheet = wb.worksheets[0]
            if (sheet.max_column or 0) > 20 or (sheet.max_row or 0) > 501:
                raise ValueError()
            cells = sheet.values
        else:
            cells = csv.reader(io.StringIO(buf.decode("utf-8-sig")))
        keys = [str(k).strip() for k in next(cells)]
        if len(set(keys)) != len(keys) or not set(keys) <= set(Bond.model_fields):
            raise HTTPException(422, "表头重复或不识别，请使用模板字段")
        entries = []
        for line, values in enumerate(cells, 2):
            if not any(v is not None and v != "" for v in values):
                continue
            if len(values) != len(keys) or line > 501:
                raise ValueError()
            args = {
                k: v.date() if isinstance(v, datetime) else v
                for k, v in zip(keys, values)
                if v is not None and v != ""
            }
            try:
                args["frequency"] = int(str(args["frequency"]))
                args.setdefault("source", "file")
                entries.append(Bond(**args))
            except (KeyError, ValueError) as exc:
                raise HTTPException(
                    422, f"第 {line} 行格式错误，请检查日期、付息次数和净价或收益率"
                ) from exc
        if not entries:
            raise ValueError()
        book = Book(version=0, bonds=entries)
        quotation(analyze, book.bonds, 0)
        return book
    except HTTPException:
        raise
    except (
        ValueError,
        TypeError,
        KeyError,
        IndexError,
        StopIteration,
        BadZipFile,
        InvalidFileException,
        ParseError,
        csv.Error,
        OSError,
    ) as exc:
        raise HTTPException(
            422, "请检查文件、重复代码和结算日。支持 UTF-8 CSV 或 XLSX，最多 500 行"
        ) from exc


app.include_router(lab_router)
app.include_router(live_router)


@app.websocket("/api/home/ws")
@app.websocket("/api/live/ws")
async def live_socket(ws: WebSocket):
    item = accounts.identify(ws)
    user = item["uid"] if item else identity(ws)
    if (
        not user
        or not same_site(ws)
        or (
            item
            and (
                item["role"] == "admin"
                or ws.query_params.get("workspace") != item["id"]
            )
        )
    ):
        await ws.close(code=1008)
        return
    if user in ws.app.state.feed.ledger.frozen:
        await ws.close(code=1008)
        return
    await ws.accept()
    dashboard = ws.scope["path"] == "/api/home/ws"
    version = None
    try:
        while True:
            if dashboard:
                message, version = await ws.app.state.dashboard.message(version)
            else:
                message = await asyncio.to_thread(ws.app.state.feed.status, user)
            if user in ws.app.state.feed.ledger.frozen or (
                item and accounts.identify(ws) is not item
            ):
                await ws.close(code=1008)
                break
            await ws.send_json(message)
            await asyncio.sleep(1 if dashboard else 0.5)
    except (WebSocketDisconnect, OSError):
        pass


app.mount(
    "/",
    StaticFiles(directory=store.root / "client/dist", html=True, check_dir=False),
    name="client",
)
