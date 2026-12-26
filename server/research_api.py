"""Versioned research endpoints. Read-only data tokens never grant workspace access."""

import hashlib
import secrets
from datetime import date
from time import time

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.openapi.utils import get_openapi
from pydantic import Field
from sqlalchemy import (
    Column,
    Integer,
    String,
    Table,
    func,
    insert,
    select,
)

from hengchuan_core.snapshot import thaw

from . import accounts, etf, rate_data, research_packets, store
from . import etf_features as ft
from .analytics import Input
from .etf_features import Dataset
from .etf_research import Selection

PREFIX = "/api/research/v1"
router = APIRouter(prefix=PREFIX)
admin = APIRouter(prefix="/api/admin/etf")
tokens = Table(
    "research_tokens",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("label", String, nullable=False),
    Column("token_hash", String, unique=True, nullable=False),
    Column("expires", Integer, nullable=False),
)
READ = {"snapshot", "datasets", "factors", "bars", "curves", "openapi.json", "archive"}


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
    from .token_center import touch

    touch(uid, hashlib.sha256(header[7:].encode()).hexdigest())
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
    from . import studio

    key = "hc_" + secrets.token_urlsafe(32)
    with studio.mutations, store.engine.begin() as db:
        studio.require(db, uid)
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


@router.get("/snapshot", summary="固定交易日历、复权行情、事件与预热数据")
def snapshot(
    symbol: str = Query(pattern=r"^[15][0-9]{5}$"),
    benchmark: str = Query(pattern=r"^[15][0-9]{5}$"),
    version: int = Query(ge=1, le=2147483647),
    benchmark_version: int = Query(ge=1, le=2147483647),
    snapshot: int | None = Query(None, ge=1, le=2147483647),
    ident: str | None = Query(None, pattern=r"^[a-f0-9]{64}$"),
):
    if symbol == benchmark:
        raise HTTPException(422, "请选择不同的标的与基准")
    cfg = Selection(
        versions={symbol: version, benchmark: benchmark_version}, snapshot=snapshot
    )
    try:
        return research_packets.resolve(cfg, ident)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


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


@router.get(
    "/curves",
    summary="快照内收益率、利差、汇率、中美利率与信用债",
    description="保留 rows。rates.catalog 为按代码列出的名称和单位，rates.series 为各代码按观测日索引的数值，区间含首尾。利差以 bp 表示。观测日期不代表可交易时点。",
)
def curves(
    snapshot: int = Query(ge=1, le=2147483647),
    start: date | None = None,
    end: date | None = None,
):
    m = store.market(snapshot)
    if not m:
        raise HTTPException(404, "快照不存在")
    rows = period(ft.rates(m), start, end)
    rates = rate_data.research_panel(m)
    rates["series"] = {k: period(v, start, end) for k, v in rates["series"].items()}
    return {"asof": m["asof"], "snapshot": snapshot, "rows": rows, "rates": rates}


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
        if getattr(cfg, "packet", None):
            return thaw(research_packets.resolve(cfg, cfg.packet, calendar))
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
