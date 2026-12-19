import asyncio
import csv
import io
import json
import os
import secrets
import threading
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
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from openpyxl import load_workbook
from openpyxl.utils.exceptions import InvalidFileException

from . import backtest, fund_rates, onshore, spot, store
from .analytics import Bond, Book, Carry, analyze, carry, model_bonds, price
from .lab import router as lab_router
from .live import Feed
from .live import router as live_router
from .sync import sync

refresh_lock = threading.Lock()
# Optional HTTP Basic for a trusted HTTPS reverse proxy. Named books are isolated.
users = json.loads(os.getenv("BOND_USERS", "{}"))


@asynccontextmanager
async def lifespan(app):
    store.schema.create_all(store.engine)
    app.state.feed = Feed()
    app.state.feed.start()
    try:
        yield
    finally:
        await app.state.feed.stop()
        store.engine.dispose()


app = FastAPI(title="衡川研究", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1500)


def identity(request):
    import base64

    user = "local"
    if users:
        try:
            scheme, encoded = request.headers.get("authorization", "").split()
            user, pwd = base64.b64decode(encoded, validate=True).decode().split(":", 1)
            if (
                scheme.lower() != "basic"
                or not pwd
                or not secrets.compare_digest(
                    users[user]["password"].encode(), pwd.encode()
                )
            ):
                raise ValueError()
        except (ValueError, KeyError, UnicodeError):
            return None
    elif request.client and request.client.host not in (
        "127.0.0.1",
        "::1",
        "testclient",
    ):
        return None
    return user


@app.middleware("http")
async def access(request: Request, call_next):
    user = identity(request)
    if user is None:
        if users:
            return JSONResponse(
                {"detail": "请登录"},
                401,
                headers={"WWW-Authenticate": 'Basic realm="BondDesk"'},
            )
        return JSONResponse({"detail": "远程访问需配置 BOND_USERS"}, 403)
    if (
        users
        and users[user].get("readonly")
        and request.method in ("POST", "PUT")
        and (
            request.url.path in ("/api/book", "/api/refresh")
            or request.url.path.startswith(("/api/lab/", "/api/live/"))
        )
    ):
        return JSONResponse({"detail": "此账号仅可查看"}, 403)
    if request.method in ("POST", "PUT") and request.headers.get("X-Bond-Desk") != "1":
        return JSONResponse({"detail": "缺少请求标识"}, 403)
    request.state.user = user
    request.state.server_ai = not users or bool(users[user].get("server_ai"))
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    if request.url.path.startswith("/api"):
        response.headers["Cache-Control"] = "no-store"
    return response


def quotation(fn, *args):
    try:
        return fn(*args)
    except (RuntimeError, ValueError, OverflowError) as exc:
        raise HTTPException(422, "计算失败，请检查债券日期、价格及收益率范围") from exc


@app.get("/api/market")
def market(snapshot: int | None = None):
    data = store.market(snapshot)
    if data is None:
        raise HTTPException(404, "尚无行情，请先同步数据")
    extended = onshore.extended_funds(data)
    return dict(
        **data,
        versions=store.versions(),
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


@app.websocket("/api/live/ws")
async def live_socket(ws: WebSocket):
    user = identity(ws)
    try:
        origin = urlsplit(ws.headers.get("origin", ""))
    except ValueError:
        await ws.close(code=1008)
        return
    if (
        user is None
        or origin.scheme not in ("http", "https")
        or origin.netloc.lower() != ws.headers.get("host", "").lower()
    ):
        await ws.close(code=1008)
        return
    await ws.accept()
    try:
        while True:
            await ws.send_json(await asyncio.to_thread(ws.app.state.feed.status, user))
            await asyncio.sleep(0.5)
    except (WebSocketDisconnect, OSError):
        pass


app.mount(
    "/",
    StaticFiles(directory=store.root / "client/dist", html=True, check_dir=False),
    name="client",
)
