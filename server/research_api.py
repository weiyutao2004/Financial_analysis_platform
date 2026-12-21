"""Versioned research endpoints. Read-only data tokens never grant workspace access."""

import asyncio
import hashlib
import logging
import secrets
from datetime import date
from time import time

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.openapi.utils import get_openapi
from pydantic import Field
from sqlalchemy import (
    JSON,
    Column,
    Integer,
    String,
    Table,
    func,
    insert,
    select,
    update,
)

from . import accounts, etf, store
from . import etf_features as ft
from . import etf_models as ml
from .analytics import Input
from .etf_features import Dataset, Experiment

PREFIX = "/api/research/v1"
router = APIRouter(prefix=PREFIX)
admin = APIRouter(prefix="/api/admin/etf")
logger = logging.getLogger(__name__)
tokens = Table(
    "research_tokens",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("label", String, nullable=False),
    Column("token_hash", String, unique=True, nullable=False),
    Column("expires", Integer, nullable=False),
)
jobs = Table(
    "etf_experiments",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("created", String, nullable=False),
    Column("status", String, nullable=False),
    Column("config", JSON, nullable=False),
    Column("calendar", JSON, nullable=False),
    Column("report", JSON, nullable=False),
    Column("message", String, nullable=False),
)

READ = {"datasets", "factors", "bars", "curves", "openapi.json", "archive"}
ACTIVE = ("queued", "training", "locked", "testing")


def read_auth(request):
    header = request.headers.get("authorization", "")
    if not header.startswith("Bearer "):
        return None
    if not request.scope["path"].startswith(PREFIX + "/"):
        return 403, "只读令牌无权访问"
    if request.method != "GET" or request.scope["path"][len(PREFIX) + 1 :] not in READ:
        return 403, "只读令牌无权访问"
    with store.engine.connect() as db:
        uid = db.scalar(
            select(tokens.c.owner)
            .join(accounts.users, accounts.users.c.uid == tokens.c.owner)
            .where(
                tokens.c.token_hash == hashlib.sha256(header[7:].encode()).hexdigest(),
                tokens.c.expires > int(time()),
                accounts.users.c.role.in_(("user", "both")),
                tokens.c.owner.not_in(select(store.pauses.c.owner)),
            )
        )
    if not uid:
        return 401, "令牌无效或过期"
    request.state.user = uid
    request.state.model_scope = uid
    request.state.server_ai = False
    return True


class Issue(Input):
    label: str = Field(min_length=1, max_length=48)
    days: int = Field(30, ge=1, le=365)


@router.get("/tokens")
def list_tokens(request: Request):
    with store.engine.connect() as db:
        return [
            dict(x)
            for x in db.execute(
                select(tokens.c.id, tokens.c.label, tokens.c.expires).where(
                    tokens.c.owner == request.state.user
                )
            ).mappings()
        ]


@router.post("/tokens")
def issue(body: Issue, request: Request):
    uid = request.state.user
    key = "hc_" + secrets.token_urlsafe(32)
    with store.engine.begin() as db:
        db.execute(
            tokens.delete().where(tokens.c.owner == uid, tokens.c.expires <= time())
        )
        if (
            db.scalar(
                select(func.count()).select_from(tokens).where(tokens.c.owner == uid)
            )
            >= 12
        ):
            raise HTTPException(429, "请先撤销不用的令牌")
        db.execute(
            insert(tokens).values(
                owner=uid,
                label=body.label,
                expires=int(time()) + 86400 * body.days,
                token_hash=hashlib.sha256(key.encode()).hexdigest(),
            )
        )
    return {"token": key}


@router.delete("/tokens/{ident}")
def revoke(ident: int, request: Request):
    with store.engine.begin() as db:
        if not db.execute(
            tokens.delete().where(
                tokens.c.owner == request.state.user, tokens.c.id == ident
            )
        ).rowcount:
            raise HTTPException(404, "令牌不存在")
    return {"ok": True}


@admin.post("/{code}/research-history")
def download_archive(code: str):
    try:
        return ft.extend(code, accounts.now())
    except etf.FEED_ERRORS as exc:
        raise HTTPException(422, "研究档案下载失败、缺少重叠或校验未通过") from exc


@router.get("/datasets", summary="ETF 目录、可复现日线版本、曲线快照和可选研究档案")
def datasets():
    with store.engine.connect() as db:
        extended = {
            r.code: {"digest": r.digest, "created": r.created}
            for r in db.execute(
                select(ft.archive.c.code, ft.archive.c.digest, ft.archive.c.created)
            )
        }
    return {**etf.index(), "snapshots": store.versions(), "extended": extended}


@router.get("/factors", summary="因子定义、单位、回看窗口和最低滞后交易日")
def catalog():
    return list(ft.CATALOG.values())


def period(rows, start, end):
    if start and end and start > end:
        raise HTTPException(422, "区间倒置")
    return {
        d: b
        for d, b in rows.items()
        if (not start or d >= str(start)) and (not end or d <= str(end))
    }


def provenance(versions):
    meta = etf.publications
    q = etf.read()["quotes"]
    with store.engine.connect() as db:
        return {
            code: dict(
                db.execute(select(meta).where(meta.c.version == v)).mappings().first()
                or (
                    {
                        "version": v,
                        "source": q[code]["source"],
                        "digest": q[code]["hash"],
                        "ingested": None,
                    }
                    if q.get(code, {}).get("version") == v
                    else {"version": v, "ingested": None}
                )
            )
            for code, v in versions.items()
        }


@router.get("/bars", summary="按代码及版本读取日线，披露不晚于截止日")
def bars(
    code: str,
    version: int = Query(ge=1, le=2147483647),
    start: date | None = None,
    end: date | None = None,
    as_of: date | None = None,
):
    if as_of:
        end = min(end, as_of) if end else as_of
    result = etf.detail(code, version)
    rows = period({r["d"]: r for r in result["bars"]}, start, end)
    for b in rows.values():
        if end and b.get("published", "") > str(end):
            for k in ("published", "duration", "convexity", "ytm", "rating", "sector"):
                b.pop(k, None)
    return {
        "code": code,
        "version": version,
        "publication": provenance({code: version})[code],
        "rows": list(rows.values()),
        "gaps": list(period(dict.fromkeys(result["gaps"]), start, end)),
    }


@router.get("/archive", summary="单独读取训练用复权档案，不可用于成交")
def archived(code: str, start: date | None = None, end: date | None = None):
    import json
    import zlib

    with store.engine.connect() as db:
        raw = db.scalar(select(ft.archive.c.rows).where(ft.archive.c.code == code))
    if not raw:
        raise HTTPException(404, "无研究档案")
    return period(json.loads(zlib.decompress(raw)), start, end)


@router.get("/curves", summary="快照内收益率、利差、美元兑离岸人民币汇率")
def curves(
    snapshot: int = Query(ge=1, le=2147483647),
    start: date | None = None,
    end: date | None = None,
):
    m = store.market(snapshot)
    if not m:
        raise HTTPException(404, "快照不存在")
    return {"asof": m["asof"], "rows": period(ft.rates(m), start, end)}


@router.get("/openapi.json", include_in_schema=False)
def docs():
    spec = get_openapi(
        title="Hengchuan Research API", version="1.0", routes=router.routes
    )
    spec["components"]["securitySchemes"] = {
        "ResearchToken": {
            "type": "http",
            "scheme": "bearer",
            "description": "只读公共研究数据",
        }
    }
    for key in READ - {"openapi.json"}:
        spec["paths"][PREFIX + "/" + key]["get"]["security"] = [{"ResearchToken": []}]
    return spec


def load_panel(cfg, calendar=None):
    try:
        return ft.panel(cfg, calendar)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/features", summary="逐日因子值，按交易日和公告日期滞后")
def calculate(body: Dataset):
    p = load_panel(body)
    indices = period({d: i for i, d in enumerate(p.days)}, body.start, body.end)
    rows = [
        {
            "d": d,
            "values": ft.features(p, body, i),
            "proxy": bool(any((p.raw(c, d) or {}).get("proxy") for c in body.versions)),
        }
        for d, i in indices.items()
    ]
    return {"fields": [f.name for f in body.factors], "rows": rows}


@router.post("/experiments/preview", summary="预览训练、验证和留出区间，不拟合模型")
def sample_counts(body: Experiment):
    return ml.preview(body, load_panel(body))


def find(db, uid, ident):
    row = db.execute(
        select(jobs).where(jobs.c.id == ident, jobs.c.owner == uid)
    ).first()
    if not row:
        raise HTTPException(404, "实验不存在")
    return row


def status(row, full=False):
    out = {
        "id": row.id,
        "created": row.created,
        "status": row.status,
        "config": row.config,
        "message": row.message,
    }
    if full:
        out["report"] = row.report
    else:
        for k in ("validation", "test"):
            if k in row.report:
                r = row.report[k]
                out[k] = {
                    "model": r["spec"]["model"],
                    "loss": r["score"]["loss"],
                    "gain": r["gain"],
                    "dd": r["dd"],
                }
    return out


@router.get("/experiments")
def listing(request: Request):
    with store.engine.connect() as db:
        return [
            status(r)
            for r in db.execute(
                select(jobs)
                .where(jobs.c.owner == request.state.user)
                .order_by(jobs.c.id.desc())
                .limit(100)
            )
        ]


@router.post(
    "/experiments", status_code=202, summary="排队训练，按验证误差选择候选模型"
)
def submit(body: Experiment, request: Request):
    uid = request.state.user
    p = load_panel(body)
    if not ml.preview(body, p)["ready"]:
        raise HTTPException(422, "训练至少 20 条，验证和测试至少各 2 条完整标签")
    with store.engine.begin() as db:
        if (
            db.scalar(
                select(func.count())
                .select_from(jobs)
                .where(jobs.c.owner == uid, jobs.c.status.in_(ACTIVE))
            )
            >= 3
        ):
            raise HTTPException(429, "已有三项实验在处理")
        ident = db.execute(
            insert(jobs).values(
                owner=uid,
                config=body.model_dump(mode="json"),
                created=accounts.now(),
                calendar=p.days,
                status="queued",
                report={},
                message="",
            )
        ).inserted_primary_key[0]
    return {"id": ident}


@router.get("/jobs/{ident}")
def result(ident: int, request: Request):
    with store.engine.connect() as db:
        return status(find(db, request.state.user, ident), True)


@router.post("/jobs/{ident}/cancel")
def cancel(ident: int, request: Request):
    uid = request.state.user
    with store.engine.begin() as db:
        row = find(db, uid, ident)
        if row.status not in ACTIVE:
            raise HTTPException(409, "任务已结束")
        db.execute(
            update(jobs)
            .where(jobs.c.id == ident, jobs.c.owner == uid, jobs.c.status.in_(ACTIVE))
            .values(status="cancelled")
        )
    return {"ok": True}


@router.post(
    "/jobs/{ident}/test",
    status_code=202,
    summary="锁定验证集优胜参数，评估一次最终测试",
)
def unlock(ident: int, request: Request):
    uid = request.state.user
    with store.engine.begin() as db:
        row = find(db, uid, ident)
        if row.status != "validated":
            raise HTTPException(409, "尚未验证或已锁定")
        spec = row.config
        seen = 0
        for other in db.scalars(
            select(jobs.c.config).where(
                jobs.c.owner == uid,
                jobs.c.status.in_(("locked", "testing", "complete")),
            )
        ):
            if (
                spec["symbol"] == other["symbol"]
                and other["test"]["start"] <= spec["test"]["end"]
                and spec["test"]["start"] <= other["test"]["end"]
            ):
                seen += 1
        if (
            db.execute(
                update(jobs)
                .where(
                    jobs.c.id == ident,
                    jobs.c.owner == uid,
                    jobs.c.status == "validated",
                )
                .values(status="locked", report={**row.report, "overlap": seen})
            ).rowcount
            != 1
        ):
            raise HTTPException(409, "已锁定")
    return {"id": ident, "overlap": seen}


class Cancelled(Exception):
    pass


def process_next():
    with store.engine.begin() as db:
        row = db.execute(
            select(jobs)
            .where(
                jobs.c.status.in_(("queued", "locked")),
                jobs.c.owner.not_in(select(store.pauses.c.owner)),
            )
            .order_by(jobs.c.id)
            .limit(1)
        ).first()
        if not row:
            return False
        test = row.status == "locked"
        running = "testing" if test else "training"
        cond = (jobs.c.id == row.id) & (jobs.c.owner == row.owner)
        if (
            db.execute(
                update(jobs)
                .where(cond, jobs.c.status == row.status)
                .values(status=running)
            ).rowcount
            != 1
        ):
            return False

    def check():
        with store.engine.connect() as db:
            if db.scalar(select(jobs.c.status).where(cond)) != running or db.scalar(
                select(store.pauses.c.owner).where(store.pauses.c.owner == row.owner)
            ):
                raise Cancelled()

    report = row.report
    message = ""
    status = "failed"
    try:
        cfg = Experiment.model_validate(row.config)
        output = ml.experiment(
            cfg,
            ft.panel(cfg, row.calendar),
            check,
            report.get("validation") if test else None,
        )
        check()
        output["publications"] = provenance(cfg.versions)
        report["test" if test else "validation"] = output
        status = "complete" if test else "validated"
    except Cancelled:
        status = "cancelled"
    except (ValueError, HTTPException) as exc:
        message = str(exc)[:120]
    except Exception:
        logger.exception("ETF experiment failed")
        message = "训练失败，请检查依赖和数据"
    with store.engine.begin() as db:
        db.execute(
            update(jobs)
            .where(cond, jobs.c.status == running)
            .values(status=status, message=message, report=report)
        )
    return True


class Worker:
    def start(self):
        with store.engine.begin() as db:
            for current, target in [("training", "queued"), ("testing", "locked")]:
                db.execute(
                    update(jobs).where(jobs.c.status == current).values(status=target)
                )
        self.done = asyncio.Event()
        self.task = asyncio.create_task(self.run())

    async def run(self):
        while not self.done.is_set():
            try:
                if await asyncio.to_thread(process_next):
                    continue
            except Exception:
                logger.exception("Experiment queue retry")
            try:
                await asyncio.wait_for(self.done.wait(), timeout=1.5)
            except TimeoutError:
                pass

    async def stop(self):
        self.done.set()
        await self.task
