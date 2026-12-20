"""Admin-controlled OANDA archive, independent of the rolling live cache."""

import asyncio
import json
import re
import zlib
from datetime import UTC, date, datetime, timedelta
from time import time
from typing import Literal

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
    func,
    insert,
    select,
    update,
)
from sqlalchemy.exc import SQLAlchemyError

from . import oanda, store
from .analytics import Input

router = APIRouter(prefix="/api/admin/history")
days = Table(
    "fx_m1_days",
    store.schema,
    Column("symbol", String, primary_key=True),
    Column("day", String, primary_key=True),
    Column("first", Integer),
    Column("last", Integer),
    Column("bars", Integer),
    Column("gaps", Integer),
    Column("size", Integer),
    Column("data", LargeBinary, nullable=False),
)
health = Table(
    "fx_health",
    store.schema,
    Column("symbol", String, primary_key=True),
    Column("day", String, primary_key=True),
    Column("report", JSON, nullable=False),
)
jobs = Table(
    "fx_m1_job",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("payload", JSON, nullable=False),
)


def pack(data):
    return zlib.compress(
        json.dumps(data, separators=(",", ":"), allow_nan=False).encode(), 3
    )


def unpack(buf):
    return json.loads(zlib.decompress(buf))


def midnight(day):
    return int(datetime.fromisoformat(day).replace(tzinfo=UTC).timestamp())


def catalog():
    with store.engine.connect() as db:
        return [
            {
                "symbol": r[0],
                "first": r[1],
                "last": r[2],
                "bars": r[3],
                "gaps": r[4],
                "size": r[5],
                "days": r[6],
            }
            for r in db.execute(
                select(
                    days.c.symbol,
                    func.min(days.c.first),
                    func.max(days.c.last),
                    func.sum(days.c.bars),
                    func.sum(days.c.gaps),
                    func.sum(days.c.size),
                    func.count(),
                )
                .group_by(days.c.symbol)
                .order_by(days.c.symbol)
            )
        ]


def save_day(symbol, day, rows):
    if not rows:
        return
    buf = pack(rows)
    # Holes within the observed range are candidates, not guaranteed outages.
    gaps = (rows[-1]["t"] - rows[0]["t"]) // 60 + 1 - len(rows)
    with store.engine.begin() as db:
        # A prior audit cannot describe a changed or manually replaced page.
        db.execute(
            health.delete().where(health.c.symbol == symbol, health.c.day == day)
        )
        db.execute(days.delete().where(days.c.symbol == symbol, days.c.day == day))
        db.execute(
            insert(days).values(
                symbol=symbol,
                day=day,
                first=rows[0]["t"],
                last=rows[-1]["t"],
                bars=len(rows),
                gaps=gaps,
                size=len(buf),
                data=buf,
            )
        )


def read_day(symbol, day):
    with store.engine.connect() as db:
        buf = db.scalar(
            select(days.c.data).where(days.c.symbol == symbol, days.c.day == day)
        )
    return unpack(buf) if buf else []


async def fetch(api, symbol, day, granularity="M1", *, since=None, until=None):
    start = midnight(day)
    left = start if since is None else since
    right = start + 86400 if until is None else until
    if not start <= left < right <= start + 86400:
        raise ValueError("invalid page")
    result = await api.get(
        "/instruments/" + symbol + "/candles",
        granularity=granularity,
        price="MBA",
        smooth="false",
        **{
            "from": datetime.fromtimestamp(left, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "to": datetime.fromtimestamp(right, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "includeFirst": "true",
        },
    )
    if result["instrument"] != symbol or result["granularity"] != granularity:
        raise ValueError("wrong series")
    out = []
    step = 60 if granularity == "M1" else 300
    for c in result["candles"]:
        b = oanda.candle(c)
        # A provider may include exactly midnight of the following page.
        if b["t"] == right:
            continue
        if (
            not b["complete"]
            or b["t"] + step > time()
            or not left <= b["t"] < right
            or b["t"] % step
            or (out and b["t"] <= out[-1]["t"])
        ):
            raise ValueError("unexpected minute")
        if any(
            not x <= m <= y
            for x, m, y in zip(b["bid"], b["mid"], b["ask"], strict=True)
        ):
            raise ValueError("mid outside spread")
        out.append(b)
    return out


def audit(local, remote, five):
    left = {r["t"]: r for r in local}
    right = {r["t"]: r for r in remote}
    diff = sum(left.get(t) != right.get(t) for t in left.keys() | right.keys())
    checked = bad = 0
    ref = {r["t"]: r for r in five}
    for t in sorted({v // 300 * 300 for v in right}):
        group = [right.get(t + k * 60) for k in range(5)]
        if not all(group):
            continue
        checked += 1
        if t not in ref or any(
            [
                group[0][s][0],
                max(x[s][1] for x in group),
                min(x[s][2] for x in group),
                group[-1][s][3],
            ]
            != ref[t][s]
            for s in ("bid", "ask", "mid")
        ):
            bad += 1
    return diff, checked, bad


class Period(Input):
    symbols: list[str] = Field(min_length=1, max_length=16)
    start: date
    end: date

    def validate_range(self):
        if (
            self.start > self.end
            or self.end >= datetime.now(UTC).date()
            or self.start.year < 2000
            or len(set(self.symbols)) != len(self.symbols)
            or any(not re.fullmatch(r"[A-Z]{3}_[A-Z]{3}", s) for s in self.symbols)
        ):
            raise HTTPException(422, "请选择有效品种及已结束的 UTC 日期")


class Plan(Period):
    mode: Literal["download", "repair", "check"] = "download"


class Removal(Period):
    confirm: Literal["DELETE"]


def load_job():
    with store.engine.connect() as db:
        return db.scalar(select(jobs.c.payload).where(jobs.c.id == 1))


def persist(job):
    with store.engine.begin() as db:
        if not db.execute(
            update(jobs).where(jobs.c.id == 1).values(payload=job)
        ).rowcount:
            db.execute(insert(jobs).values(id=1, payload=job))


def new_job(plan):
    n = (plan.end - plan.start).days + 1
    return {
        **plan.model_dump(mode="json"),
        "total": len(plan.symbols) * n,
        "index": 0,
        "state": "running",
        "error": "",
        "current": "",
        "summary": {
            s: {
                "bars": 0,
                "empty": 0,
                "skipped": 0,
                "missing": 0,
                "diff": 0,
                "checked": 0,
                "bad": 0,
                "flagged": [],
            }
            for s in plan.symbols
        },
    }


async def page(api, mode, symbol, day):
    local = await asyncio.to_thread(read_day, symbol, day)
    if mode == "download" and local:
        return {"skipped": 1}
    remote = await fetch(api, symbol, day)
    result = {"bars": len(remote), "empty": int(not remote)}
    if mode == "check":
        five = await fetch(api, symbol, day, "M5") if remote else []
        diff, checked, bad = audit(local, remote, five)
        result.update(diff=diff, checked=checked, bad=bad)
    elif remote:
        # Never replace a wider cached range with a truncated response.
        by_time = {r["t"]: r for r in local}
        by_time.update((r["t"], r) for r in remote)
        await asyncio.to_thread(
            save_day, symbol, day, sorted(by_time.values(), key=lambda b: b["t"])
        )
    if remote:
        result["missing"] = (remote[-1]["t"] - remote[0]["t"]) // 60 + 1 - len(remote)
    return result


class Downloader:
    def __init__(self):
        self.writing = asyncio.Lock()
        self.task = None
        self.pause = False
        job = load_job()
        if job and job["state"] == "running":
            persist({**job, "state": "paused"})

    @property
    def active(self):
        return bool(self.task and not self.task.done())

    def start(self, cfg, job):
        if self.active:
            raise HTTPException(409, "下载任务正在运行")
        if not cfg or not set(job["symbols"]) <= set(cfg.symbols):
            raise HTTPException(422, "请先在行情接入配置所选品种")
        self.pause = False
        job.update(state="running", error="")
        persist(job)
        self.task = asyncio.create_task(self.run(cfg, job))

    async def run(self, cfg, job):
        try:
            async with httpx.AsyncClient() as client:
                api = oanda.Practice(cfg, client)
                if not set(job["symbols"]) <= set(await api.discover()):
                    raise oanda.FeedError("当前账户不支持所选品种")
                while job["index"] < job["total"] and not self.pause:
                    i, d = divmod(job["index"], job["total"] // len(job["symbols"]))
                    symbol = job["symbols"][i]
                    day = str(date.fromisoformat(job["start"]) + timedelta(days=d))
                    job["current"] = symbol + " · " + day
                    await asyncio.to_thread(persist, job)
                    for attempt in range(3):
                        try:
                            async with self.writing:
                                data = await page(api, job["mode"], symbol, day)
                            break
                        except (httpx.HTTPError, oanda.FeedError):
                            if attempt == 2:
                                raise
                            await asyncio.sleep(2**attempt)
                    stats = job["summary"][symbol]
                    for key, value in data.items():
                        stats[key] += value
                    if len(stats["flagged"]) < 20 and (
                        data.get("missing")
                        or data.get("diff")
                        or data.get("bad")
                        or (data.get("empty") and date.fromisoformat(day).weekday() < 5)
                    ):
                        stats["flagged"].append(day)
                    job["index"] += 1
                    await asyncio.sleep(0 if data.get("skipped") else 0.22)
                job["state"] = "done" if job["index"] == job["total"] else "paused"
        except asyncio.CancelledError:
            job["state"] = "paused"
            raise
        except (*oanda.READ_ERRORS, SQLAlchemyError) as exc:
            job.update(state="error", error=oanda.diagnostic(exc))
        finally:
            await asyncio.to_thread(persist, job)

    async def stop(self):
        if self.active:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)


@router.get("")
def status(request: Request):
    cfg = request.app.state.feed.cfg
    return {
        "symbols": cfg.symbols if cfg else [],
        "catalog": catalog(),
        "job": load_job(),
    }


@router.post("")
async def start(plan: Plan, request: Request):
    plan.validate_range()
    request.app.state.archive.start(request.app.state.feed.cfg, new_job(plan))
    return {"ok": True}


@router.post("/pause")
async def pause(request: Request):
    request.app.state.archive.pause = True
    return {"ok": True}


@router.post("/resume")
async def resume(request: Request):
    job = load_job()
    if not job or job["index"] >= job["total"]:
        raise HTTPException(409, "没有待续传任务")
    request.app.state.archive.start(request.app.state.feed.cfg, job)
    return {"ok": True}


@router.post("/remove")
async def remove(plan: Removal, request: Request):
    plan.validate_range()
    if request.app.state.archive.active or request.app.state.archive.writing.locked():
        raise HTTPException(409, "下载任务正在运行")
    with store.engine.begin() as db:
        db.execute(
            health.delete().where(
                health.c.symbol.in_(plan.symbols),
                health.c.day.between(str(plan.start), str(plan.end)),
            )
        )
        result = db.execute(
            days.delete().where(
                days.c.symbol.in_(plan.symbols),
                days.c.day.between(str(plan.start), str(plan.end)),
            )
        )
    return {"days": result.rowcount}
