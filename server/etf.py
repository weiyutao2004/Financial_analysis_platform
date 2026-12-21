"""Separate ETF publications. An ETF sync never advances a desk or paper account."""

import asyncio
import json
import logging
import statistics
import struct
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from sqlalchemy import (
    JSON,
    Column,
    Integer,
    LargeBinary,
    String,
    Table,
    insert,
    select,
    update,
)

from . import etf_data as data
from . import store
from .analytics import Input
from .etf_backtest import Strategy, simulate
from .etf_research import Study, study

router = APIRouter()
state = Table(
    "etf_service",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("payload", JSON, nullable=False),
)
history = Table(
    "etf_history",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("code", String, nullable=False, index=True),
    Column("bars", LargeBinary, nullable=False),
)
# Old versions predate receipt tracking. Never backdate their ingestion.
publications = Table(
    "etf_publications",
    store.schema,
    Column("version", Integer, primary_key=True, autoincrement=False),
    Column("ingested", String, nullable=False),
    Column("source", String, nullable=False),
    Column("digest", String, nullable=False),
)
logger = logging.getLogger(__name__)
FEED_ERRORS = (
    httpx.HTTPError,
    ValueError,
    TypeError,
    OverflowError,
    KeyError,
    AttributeError,
    IndexError,
    struct.error,
    ArithmeticError,
)


class Settings(Input):
    enabled: bool = False
    hour: int = Field(19, ge=0, le=23)
    codes: list[str] = Field(
        default_factory=lambda: [
            "511090",
            "511130",
            "511010",
            "511260",
            "511360",
            "159395",
        ],
        max_length=200,
    )


def read():
    with store.engine.connect() as db:
        obj = db.scalar(select(state.c.payload).where(state.c.id == 1))
    if obj:
        return obj
    stamp, catalog = data.directory()
    return {
        "stamp": stamp,
        "catalog": catalog,
        "quotes": {},
        "errors": {},
        "settings": Settings().model_dump(),
        "calendar": [],
        "last": None,
        "nextRun": None,
        "notes": [],
    }


def save(obj, changes=None):
    with store.engine.begin() as db:
        for code, blob in (changes or {}).items():
            key = db.execute(
                insert(history).values(code=code, bars=blob)
            ).inserted_primary_key[0]
            db.execute(
                insert(publications).values(
                    version=key,
                    ingested=datetime.now(UTC).isoformat(),
                    source=obj["quotes"][code]["source"],
                    digest=sha256(blob).hexdigest(),
                )
            )
            obj["quotes"][code]["version"] = key
        if not db.execute(
            update(state).where(state.c.id == 1).values(payload=obj)
        ).rowcount:
            db.execute(insert(state).values(id=1, payload=obj))


def load(code, version):
    if not 1 <= version <= 2147483647:
        raise HTTPException(404, "无效版本")
    with store.engine.connect() as db:
        blob = db.scalar(
            select(history.c.bars).where(
                history.c.id == version, history.c.code == code
            )
        )
    if not blob:
        raise HTTPException(404, "找不到该代码的数据版本")
    return json.loads(zlib.decompress(blob))


def price_stats(rows):
    r = [b["ret"] for b in rows[-250:] if b["ret"] is not None]
    nav = [b["total"] for b in rows[-251:]]
    high = nav[0]
    dd = 0
    for value in nav:
        high = max(high, value)
        dd = min(dd, value / high - 1)
    vol = statistics.stdev(r) * 250**0.5 if len(r) > 1 else None
    return {
        "vol": vol,
        "drawdown": dd,
        "sharpe": statistics.mean(r) * 250 / vol if vol else None,
        "returns": [
            rows[-1]["total"] / rows[-n - 1]["total"] - 1 if len(rows) > n else None
            for n in [1, 5, 21, 250]
        ],
    }


def stage(obj, changes, c, bars, source):
    rows = data.adjusted(c, bars, obj["catalog"][c]["group"])
    last = rows[-1]
    blob = zlib.compress(
        json.dumps(
            bars, sort_keys=True, separators=(",", ":"), allow_nan=False
        ).encode()
    )
    digest = sha256(blob).hexdigest()
    previous = obj["quotes"].get(c, {})
    identical = previous.get("hash") == digest
    if not identical:
        changes[c] = blob
    obj["quotes"][c] = dict(
        first=rows[0]["d"],
        last=last["d"],
        count=len(rows),
        hash=digest,
        source=previous["source"] if identical else source,
        price=last["c"],
        amount=last["a"],
        turn=statistics.median(b["a"] for b in rows[-20:]),
        nav=last.get("nav"),
        shares=last.get("shares"),
        flags=sum(bool(b["flags"]) for b in rows),
        manual=sum(bool(b.get("manual") or "cash" in b) for b in bars),
        **price_stats(rows),
    )
    if identical:
        obj["quotes"][c]["version"] = previous["version"]


def refresh(obj):
    notes = []
    changes = {}
    errors = {}
    stamp = datetime.now(data.CN)
    codes = obj["settings"]["codes"]
    try:
        dt, cat = data.directory(json.loads(data.fetch(data.CATALOG)))
        if dt < obj["stamp"] or len(cat) < len(obj["catalog"]) * 0.9:
            raise ValueError()
        for c, r in obj["catalog"].items():
            if c not in cat:
                cat[c] = dict(r, inactive=True)
            elif r["listed"] != cat[c]["listed"]:
                raise ValueError()
        obj.update(stamp=dt, catalog=cat)
    except FEED_ERRORS:
        notes.append("目录异常，沿用上次版本")
    shares = {}
    for market, prefix in [("SH", "5"), ("SZ", "1")]:
        if not any(c.startswith(prefix) for c in codes):
            continue
        try:
            shares[prefix] = data.parse_shares(
                data.fetch(data.SHARES + market.lower() + "_hist.json"), market
            )
        except FEED_ERRORS:
            notes.append(market + " 份额未更新")

    def get(c):
        return data.decode(data.fetch(data.BOARD + "hist/" + c + ".bin"), c)

    calendar = set(obj["calendar"])
    observed = {}
    with ThreadPoolExecutor(4) as pool:
        jobs = {c: pool.submit(get, c) for c in dict.fromkeys(["511010", *codes])}
        for c, job in jobs.items():
            try:
                new = job.result()
                if c == "511010":
                    calendar.update(b["d"] for b in new)
                if c not in codes:
                    continue
                prior = obj["quotes"].get(c)
                old = load(c, prior["version"]) if prior else []
                split = (*shares[c[0]], c) if c[0] in shares else None
                bars = data.merge(old, new, obj["catalog"][c]["listed"], split)
                stage(obj, changes, c, bars, "etf-board")

                observed[c] = {b["d"] for b in bars}
                calendar.update(observed[c])
            except FEED_ERRORS as exc:
                errors[c] = (
                    str(exc)[:100] if type(exc) is ValueError else "拉取或校验失败"
                )
    # Report internal calendar holes separately from stale last dates.
    for c in codes:
        if c in errors:
            continue
        q = obj["quotes"][c]
        gaps = sorted(d for d in calendar - observed[c] if q["first"] < d < q["last"])
        q["gaps"] = gaps
        if gaps:
            errors[c] = "缺日待核 " + ", ".join(gaps[:3])
        if (
            q["last"] < max(calendar)
            or (stamp.date() - date.fromisoformat(q["last"])).days > 4
        ):
            errors[c] = "日线滞后"
    next_day = stamp.replace(
        hour=obj["settings"]["hour"], minute=0, second=0, microsecond=0
    )
    if next_day <= stamp:
        next_day += timedelta(days=1)
    if notes or any(not msg.startswith("缺日待核") for msg in errors.values()):
        next_day = min(next_day, stamp + timedelta(hours=1))
    obj.update(
        calendar=sorted(calendar),
        notes=notes,
        last=stamp.isoformat(),
        errors=errors,
        nextRun=next_day.isoformat(),
        changed=len(changes),
    )
    save(obj, changes)


class Worker:
    def __init__(self):
        self.job = None
        self.failure = None
        self.lock = asyncio.Lock()

    def busy(self):
        return bool(self.job and not self.job.done())

    def start(self):
        self.loop = asyncio.create_task(self.schedule())

    async def stop(self):
        self.loop.cancel()
        await asyncio.gather(self.loop, return_exceptions=True)
        if self.job:
            await asyncio.wrap_future(self.job)

    async def schedule(self):
        while True:
            await asyncio.sleep(45)
            try:
                async with self.lock:
                    if self.busy():
                        continue
                    obj = await asyncio.to_thread(read)
                    now = datetime.now(data.CN)
                    cfg = obj["settings"]
                    due = (
                        now.isoformat() >= obj["nextRun"]
                        if obj["nextRun"]
                        else now.hour >= cfg["hour"]
                    )
                    if cfg["enabled"] and due:
                        self.launch(obj)
            except Exception:
                logger.exception("ETF scheduler will retry")

    def launch(self, obj):
        self.failure = None

        async def run():
            try:
                await asyncio.to_thread(refresh, obj)
            except Exception:
                self.failure = "本次更新未发布，保留原版本"
                logger.exception("ETF update failed")

        self.job = asyncio.run_coroutine_threadsafe(run(), self.loop.get_loop())


def overview(obj):
    return {
        "stamp": obj["stamp"],
        "catalog": obj["catalog"],
        "quotes": obj["quotes"],
        "errors": obj["errors"],
        "last": obj["last"],
        "notes": obj["notes"],
        "today": data.today(),
    }


@router.get("/api/etf")
def index():
    return overview(read())


@router.get("/api/admin/etf")
def status(request: Request):
    w = request.app.state.etf
    obj = read()
    return dict(
        **overview(obj),
        settings=obj["settings"],
        nextRun=obj["nextRun"],
        busy=w.busy(),
        failure=w.failure,
        changed=obj.get("changed"),
    )


@router.put("/api/admin/etf")
@router.post("/api/admin/etf/run")
async def config(request: Request, body: Settings):
    worker = request.app.state.etf
    async with worker.lock:
        if worker.busy():
            raise HTTPException(409, "更新正在执行")
        obj = await asyncio.to_thread(read)
        run = request.method == "POST"
        if (
            (not body.codes and (body.enabled or run))
            or len(set(body.codes)) != len(body.codes)
            or set(body.codes) - obj["catalog"].keys()
        ):
            raise HTTPException(422, "请检查维护品种")
        if obj["settings"] != body.model_dump():
            obj.update(settings=body.model_dump(), nextRun=None)
            await asyncio.to_thread(save, obj)
        if run:
            worker.launch(obj)
        return {"ok": True}


@router.post("/api/admin/etf/{code}/import")
async def manual(code: str, request: Request):
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > 3_000_000:
            raise HTTPException(413, "文件过大")
    worker = request.app.state.etf
    async with worker.lock:
        if worker.busy():
            raise HTTPException(409, "更新正在执行")
        obj = await asyncio.to_thread(read)
        if code not in obj["catalog"]:
            raise HTTPException(404, "未知代码")

        def patch():
            q = obj["quotes"].get(code)
            old = load(code, q["version"]) if q else []
            changes = {}
            try:
                rows = data.overrides(buf, code, old, obj["catalog"][code]["listed"])
                stage(obj, changes, code, rows, "CSV")
                obj["calendar"] = sorted(set(obj["calendar"]) | {b["d"] for b in rows})
            except (
                ValueError,
                KeyError,
                TypeError,
                OverflowError,
                AttributeError,
                ArithmeticError,
            ) as exc:
                raise HTTPException(
                    422, "请检查 CSV 列、价格、日期、分红与代码"
                ) from exc
            obj["errors"].pop(code, None)
            save(obj, changes)

        await asyncio.to_thread(patch)
        return {"ok": True}


@router.get("/api/etf/{code}/{version}")
@router.get("/api/admin/etf/{code}/{version}")
def detail(code: str, version: int):
    obj = read()
    bars = data.adjusted(code, load(code, version), obj["catalog"][code]["group"])
    gaps = sorted(
        d
        for d in set(obj["calendar"]) - {b["d"] for b in bars}
        if bars[0]["d"] < d < bars[-1]["d"]
    )
    data.disclosures(bars, obj["calendar"])
    return {"bars": bars, "gaps": gaps}


def inputs(body, trim=False):
    from .etf_research import levels

    obj = read()
    market = store.market(body.snapshot) if body.snapshot else {}
    if market is None:
        raise HTTPException(404, "快照不存在")
    books = {}
    dates = set(obj["calendar"])
    for c, v in body.versions.items():
        if c not in obj["catalog"] or not 1 <= v <= 2147483647:
            raise HTTPException(422, "未知代码或版本")
        rows = data.adjusted(c, load(c, v), obj["catalog"][c]["group"])
        books[c] = {
            r["d"]: r
            for r in rows
            if not trim
            or (
                (not body.start or r["d"] >= str(body.start))
                and (not body.end or r["d"] <= str(body.end))
            )
        }
        if not books[c]:
            raise HTTPException(422, "所选区间没有行情")
        dates.update(books[c])
    return books, sorted(dates), levels(market)


@router.post("/api/etf/study")
def research(body: Study):
    try:
        return study(body, *inputs(body, True))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/api/etf/backtest")
def replay(body: Strategy):
    try:
        if body.rule == "liquidity":
            catalog = read()["catalog"]
            if len({catalog.get(k, {}).get("index") for k in body.weights}) > 1:
                raise ValueError("流动性优选仅适用于同一指数")
        result = simulate(body, *inputs(body))
        return dict(result, parameters=body.model_dump(mode="json"))
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
