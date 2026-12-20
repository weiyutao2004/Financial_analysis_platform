"""Persistent, single-process maintenance for shared quotes. No user ledger access."""

import asyncio
import itertools
import logging
import shutil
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
    Table,
    func,
    insert,
    select,
    update,
)
from sqlalchemy.exc import SQLAlchemyError

from . import archive, oanda, quality, store
from .admin import refresh_lock
from .analytics import Input
from .sync import SourcesUnavailable, sync

router = APIRouter(prefix="/api/admin/maintenance")
settings = Table(
    "fx_schedule",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("config", JSON, nullable=False),
    Column("progress", JSON, nullable=False),
)
health = archive.health
events = Table(
    "fx_events",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("record", JSON, nullable=False),
)
DAY = timedelta(days=1)
logger = logging.getLogger(__name__)


class Pair(Input):
    symbol: str = Field(pattern=r"^[A-Z]{3}_[A-Z]{3}$")
    home: bool = True
    archive: bool = False
    repair: bool = True
    keep: Literal[0, 1, 3, 5, 10] = 0


class Schedule(Input):
    enabled: bool = False
    pairs: list[Pair] = Field(default_factory=list, max_length=16)
    lookback: int = Field(30, ge=1, le=3650, strict=True)
    interval: Literal[5, 15, 30, 60] = 15
    daily: str = Field("08:15", pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")
    audit: str = Field("08:30", pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")
    recent: int = Field(7, ge=1, le=30, strict=True)
    weekly: int = Field(90, ge=0, le=365, strict=True)
    snapshots: bool = False
    snapshotAt: str = Field("09:00", pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")


class Change(Input):
    config: Schedule
    confirmRetention: bool = False
    runNow: bool = False


def read_plan():
    with store.engine.connect() as db:
        row = db.execute(select(settings)).first()
        return (
            (Schedule.model_validate(row.config), row.progress)
            if row
            else (Schedule(), {})
        )


def write_plan(cfg, state):
    data = {"config": cfg.model_dump(), "progress": state}
    with store.engine.begin() as db:
        if not db.execute(
            update(settings).where(settings.c.id == 1).values(**data)
        ).rowcount:
            db.execute(insert(settings).values(id=1, **data))


def log_event(record):
    with store.engine.begin() as db:
        ident = db.execute(insert(events).values(record=record)).inserted_primary_key[0]
        db.execute(events.delete().where(events.c.id <= ident - 3000))


def remember(symbol, day, result):
    with store.engine.begin() as db:
        db.execute(
            health.delete().where(health.c.symbol == symbol, health.c.day == day)
        )
        db.execute(insert(health).values(symbol=symbol, day=day, report=result))


def expiry(today, years):
    if not years:
        return date.min
    try:
        return today.replace(year=today.year - years)
    except ValueError:
        return today.replace(year=today.year - years, day=28)


def cleanup(symbol, cut):
    with store.engine.begin() as db:
        d = archive.days
        deleted = db.execute(
            d.delete().where(d.c.symbol == symbol, d.c.day < str(cut))
        ).rowcount
        db.execute(
            health.delete().where(health.c.symbol == symbol, health.c.day < str(cut))
        )
        return deleted


def gap_ranges(rows):
    spans = []
    missing = 0
    for a, b in itertools.pairwise(rows):
        diff = (b["t"] - a["t"]) // 60 - 1
        if diff > 0:
            missing += diff
            if len(spans) < 40:
                spans.append([a["t"] + 60, b["t"] - 60])
    return missing, spans


def merged(left, right):
    by_time = {b["t"]: b for b in left}
    by_time.update({b["t"]: b for b in right})
    return [by_time[t] for t in sorted(by_time)]


def detail(local, remote, five):
    diff, count, bad = archive.audit(local, remote, five)
    gaps, spans = gap_ranges(remote)
    # A five-minute candle missing *all* of its M1 bars is also an anomaly.
    left = {x["t"]: x for x in local}
    right = {x["t"]: x for x in remote}
    different = [
        t for t in sorted(left.keys() | right.keys()) if left.get(t) != right.get(t)
    ]
    buckets = {r["t"] // 300 * 300 for r in remote}
    absent = [r["t"] for r in five if r["t"] not in buckets]
    return {
        "diff": diff,
        "checked": count,
        "bad": bad,
        "missing": gaps + len(right.keys() - left.keys()),
        "different": different[:40],
        "ranges": spans,
        "absent": absent[:40],
        "absentCount": len(absent),
    }


async def verify(api, pair, day, local):
    s = pair.symbol
    remote = await archive.fetch(api, s, day)
    five = await archive.fetch(api, s, day, "M5")
    initial = detail(local, remote, five)
    result = initial
    repaired = changed = 0
    if pair.repair and (
        initial["diff"]
        or initial["missing"]
        or initial["bad"]
        or initial["absentCount"]
        or (not remote and date.fromisoformat(day).weekday() < 5)
    ):
        # Confirm upstream revisions with a second read. Never erase a cached bar
        # because a response was truncated or a provider removed a quote.
        fresh = await archive.fetch(api, s, day)
        reference = await archive.fetch(api, s, day, "M5")
        index = {b["t"]: b for b in local}
        first = {b["t"]: b for b in remote}
        allowed = [b for b in fresh if b["t"] not in index or first.get(b["t"]) == b]
        candidate = merged(local, allowed)
        result = detail(candidate, fresh, reference)
        if not result["bad"] and not result["absentCount"] and result["checked"]:
            if candidate != local:
                repaired = len(candidate) - len(local)
                changed = sum(b["t"] in index and b != index[b["t"]] for b in allowed)
                await asyncio.to_thread(archive.save_day, s, day, candidate)
                local = candidate
        else:
            result = detail(local, fresh, reference)
        remote = fresh
    if (
        not remote
        and not local
        and date.fromisoformat(day).weekday() >= 5
        and not result["absentCount"]
    ):
        status = "closed"
    elif not result["checked"] or any(
        result[k] for k in ("diff", "bad", "missing", "absentCount")
    ):
        status = "review"
    else:
        status = "repaired" if repaired or changed else "ok"
    return dict(
        **result,
        before=initial["diff"],
        added=repaired,
        changed=changed,
        status=status,
        bars=len(local),
    )


async def collect(api, pair, kind, day, stamp):
    s = pair.symbol
    local = await asyncio.to_thread(archive.read_day, s, day)
    if kind in ("audit", "weekly"):
        return await verify(api, pair, day, local)
    if kind == "minutes":
        # Exclude the forming minute. Re-read two recent minutes after a restart.
        left = (
            max(archive.midnight(day), local[-1]["t"] - 60)
            if local
            else archive.midnight(day)
        )
        right = stamp // 60 * 60
        if right <= left:
            return {"status": "idle", "added": 0}
        remote = await archive.fetch(api, s, day, since=left, until=right)
    else:
        remote = await archive.fetch(api, s, day)
    # Incremental pulls add bars only. Revisions are applied by verified audits.
    rows = merged(remote, local)
    previous = {r["t"]: r for r in local}
    revisions = sum(b["t"] in previous and previous[b["t"]] != b for b in remote)
    if rows != local:
        await asyncio.to_thread(archive.save_day, s, day, rows)
    gaps, spans = gap_ranges(rows)
    status = "ok" if remote else "idle"
    if kind == "daily":
        if not remote:
            status = (
                "closed"
                if not rows and date.fromisoformat(day).weekday() >= 5
                else "review"
            )
        elif gaps or revisions:
            status = "review"
        if status == "review" and pair.repair:
            result = await verify(api, pair, day, rows)
            result["added"] += len(rows) - len(local)
            return result
    return {
        "status": status,
        "added": len(rows) - len(local),
        "diff": revisions,
        "bars": len(rows),
        "missing": gaps,
        "ranges": spans,
    }


def scheduled_day(stamp, clock):
    # Admin clocks use Beijing time. Each run covers the UTC day ending
    # before the scheduled instant, including on a late boot.
    h, m = map(int, clock.split(":"))
    offset = ((h - 8) % 24) * 3600 + m * 60
    return datetime.fromtimestamp(stamp - offset, UTC).date()


def pending(cfg, state, now):
    today = datetime.fromtimestamp(now, UTC).date()
    manual = "_once" in state
    if cfg.snapshots:
        target = str(scheduled_day(now, cfg.snapshotAt))
        if state.get("snapshot", {}).get("done") != target:
            yield "snapshot", None, target, target
    for pair in cfg.pairs:
        if not pair.archive:
            continue
        s = pair.symbol
        cutoff = expiry(today, pair.keep)
        tick = now // (cfg.interval * 60)
        if state.get("minutes:" + s, {}).get("done") != tick:
            yield "minutes", pair, str(today), tick
        target = (today if manual else scheduled_day(now, cfg.daily)) - DAY
        if (
            cfg.enabled
            and pair.keep
            and state.get("purge:" + s, {}).get("done") != str(today)
        ):
            yield "purge", pair, str(cutoff), str(today)
        progress = state.get("daily:" + s, {})
        start = (
            date.fromisoformat(progress["done"]) + DAY
            if progress.get("done")
            else date.fromisoformat(progress["from"])
            if "from" in progress
            else today - cfg.lookback * DAY
        )
        start = max(start, cutoff)
        if start <= target:
            yield "daily", pair, str(start), str(start)
        through = (today if manual else scheduled_day(now, cfg.audit)) - DAY
        # Avoid checking a missing day before the initial backfill reaches it.
        through = min(through, target)
        if start <= through:
            continue
        for kind, n in (("audit", cfg.recent), ("weekly", cfg.weekly)):
            if not n:
                continue
            end = (
                through
                if kind == "audit"
                else through - DAY * ((through.weekday() - 5) % 7)
            )
            st = state.get(kind + ":" + s, {})
            if st.get("done", "") >= str(end):
                continue
            first = (
                date.fromisoformat(progress.get("first", progress["from"]))
                if "from" in progress
                else today - cfg.lookback * DAY
            )
            day = max(end - (n - 1) * DAY, cutoff, first)
            if st.get("end") == str(end):
                day = max(day, date.fromisoformat(st["next"]))
            if day <= end:
                yield kind, pair, str(day), str(end)


def snapshot():
    if not refresh_lock.acquire(False):
        raise RuntimeError("busy")
    try:
        market = sync()
        check = quality.audit(market, datetime.now(UTC).date())
        problems = check["issues"] + check["checks"]
        return {
            "status": "review" if problems else "ok",
            "snapshot": market["id"],
            "problems": problems,
        }
    finally:
        refresh_lock.release()


class Worker:
    def __init__(self, feed, downloader):
        self.feed = feed
        self.downloader = downloader
        self.cfg, self.progress = read_plan()
        self.current = None
        self.wake = asyncio.Event()
        self.validated = None
        self.accepted = set()
        self.task = None
        self.closing = False
        self.idle = asyncio.Event()
        self.idle.set()

    def hidden(self):
        return {p.symbol for p in self.cfg.pairs if not p.home}

    def start(self):
        self.task = asyncio.create_task(self.loop())

    async def stop(self):
        self.wake.set()
        self.closing = True
        if self.task:
            await self.task

    async def loop(self):
        async with httpx.AsyncClient() as client:
            while not self.closing:
                self.wake.clear()
                try:
                    worked = await self.tick(client, int(time()))
                    delay = 0.45 if worked else 10
                except Exception:
                    logger.exception("Maintenance state unavailable, retrying")
                    delay = 30
                if self.closing:
                    break
                try:
                    await asyncio.wait_for(self.wake.wait(), delay)
                except TimeoutError:
                    pass

    async def execute(self, client, kind, pair, day, stamp):
        if kind == "snapshot":
            return await asyncio.to_thread(snapshot)
        if pair and (not self.feed.cfg or pair.symbol not in self.feed.cfg.symbols):
            raise oanda.FeedError("请先在行情接入配置所选品种")
        if kind == "purge":
            removed = await asyncio.to_thread(cleanup, pair.symbol, day)
            return {"status": "ok", "removed": removed}
        cfg = self.feed.cfg
        api = oanda.Practice(cfg, client)
        if self.validated != cfg:
            self.accepted = set(await api.discover())
            self.validated = cfg
        if pair.symbol not in self.accepted:
            raise oanda.FeedError("当前账户不支持所选品种")
        result = await collect(api, pair, kind, day, stamp)
        if kind != "minutes":
            await asyncio.to_thread(
                remember, pair.symbol, day, dict(result, at=stamp, kind=kind)
            )
        return result

    async def tick(self, client, stamp):
        # Freeze a manual pass at its request time, including across restarts.
        # A paused plan stops after one attempt per unit, without retention deletes.
        once = self.progress.get("_once")
        if (
            (not self.cfg.enabled and not once)
            or self.downloader.active
            or self.current
        ):
            return False
        tasks = []
        asof = once["at"] if once else stamp
        for kind, pair, day, tag in pending(self.cfg, self.progress, asof):
            key = kind + ":" + pair.symbol if pair else kind
            st = self.progress.get(key, {})
            if once and st.get("error"):
                continue
            if st.get("retry", 0) <= stamp:
                tasks.append((st.get("at", 0), key, kind, pair, day, tag))
        if not tasks:
            if once:
                finished = {k: v for k, v in self.progress.items() if k != "_once"}
                write_plan(self.cfg, finished)
                self.progress = finished
            return False
        _, key, kind, pair, day, tag = min(tasks, key=lambda row: row[0])
        unit = {
            "at": stamp,
            "kind": kind,
            "day": day,
            "symbol": pair.symbol if pair else "",
        }
        st = self.progress.setdefault(key, {})
        if kind == "daily" and "from" not in st:
            # Include earlier manually archived days in scheduled checks, without
            # widening a newly enabled download beyond the selected backfill.
            st["from"] = day
            with store.engine.connect() as db:
                first = db.scalar(
                    select(func.min(archive.days.c.day)).where(
                        archive.days.c.symbol == pair.symbol
                    )
                )
            st["first"] = min(day, first or day)
        self.current = unit
        self.idle.clear()
        try:
            try:
                async with self.downloader.writing:
                    result = await self.execute(client, kind, pair, day, asof)
            except (*oanda.READ_ERRORS, SQLAlchemyError, RuntimeError) as exc:
                self.validated = None
                failures = st.get("failures", 0) + 1
                reason = (
                    oanda.diagnostic(exc)
                    if kind != "snapshot"
                    else str(exc)
                    if isinstance(exc, SourcesUnavailable)
                    else "快照同步失败或正在同步"
                )
                st.update(
                    at=stamp,
                    failures=failures,
                    retry=stamp + min(3600, 15 * 2 ** min(failures, 8)),
                    error=reason,
                )
                result = {"status": "error", "retry": st["retry"], "error": reason}
            else:
                st.update(at=stamp, failures=0, retry=0, error="")
                if kind in ("audit", "weekly") and day < tag:
                    st.update(end=tag, next=str(date.fromisoformat(day) + DAY))
                else:
                    st.update(done=tag)
                    st.pop("end", None)
                    st.pop("next", None)
            st["last"] = {**unit, **result}
            await asyncio.to_thread(log_event, st["last"])
            await asyncio.to_thread(write_plan, self.cfg, self.progress)
        finally:
            self.current = None
            self.idle.set()
        return True

    def configure(self, cfg, force=False):
        if self.current:
            raise HTTPException(409, "正在处理当页，请稍后保存")
        old = {p.symbol: p for p in self.cfg.pairs}
        selected = {p.symbol for p in cfg.pairs if p.archive}
        if force and not (selected or cfg.snapshots):
            raise HTTPException(422, "请先勾选历史存储或每日同步多市场快照")
        progress = {
            k: dict(v)
            for k, v in self.progress.items()
            if (k == "snapshot" and cfg.snapshots) or k.partition(":")[2] in selected
        }
        for pair in cfg.pairs:
            prior = old.get(pair.symbol)
            if (
                force
                or prior != pair
                or self.cfg.lookback != cfg.lookback
                or self.cfg.recent != cfg.recent
                or self.cfg.weekly != cfg.weekly
                or self.cfg.interval != cfg.interval
            ):
                for kind in ("minutes", "audit", "weekly", "purge"):
                    progress.pop(kind + ":" + pair.symbol, None)
            if (
                not prior
                or self.cfg.lookback < cfg.lookback
                or prior.keep
                and (not pair.keep or pair.keep > prior.keep)
            ):
                progress.pop("daily:" + pair.symbol, None)
        if force:
            progress.pop("snapshot", None)
            for st in progress.values():
                st.update(retry=0, failures=0, error="")
            progress["_once"] = {"at": int(time())}
        write_plan(cfg, progress)
        self.cfg, self.progress = cfg, progress
        self.wake.set()


@router.put("")
async def change(body: Change, request: Request):
    worker = request.app.state.maintenance
    cfg = body.config
    if any(p.keep and p.archive for p in cfg.pairs) and not body.confirmRetention:
        raise HTTPException(422, "请确认自动清理过期分钟行情")
    allowed = set(worker.feed.cfg.symbols) if worker.feed.cfg else set()
    names = [p.symbol for p in cfg.pairs]
    if len(set(names)) != len(names) or not set(names) <= allowed:
        raise HTTPException(422, "请先在行情接入配置所选品种")
    await worker.idle.wait()
    worker.configure(cfg, body.runNow)
    return {"ok": True}


@router.post("/run")
async def run(request: Request):
    worker = request.app.state.maintenance
    if not worker.cfg.enabled:
        raise HTTPException(409, "请先启用自动维护")
    await worker.idle.wait()
    worker.configure(worker.cfg, True)
    return {"ok": True}


@router.get("")
def report(request: Request):
    worker = request.app.state.maintenance
    cfg, progress = read_plan()
    symbols = worker.feed.cfg.symbols if worker.feed.cfg else []
    with store.engine.connect() as db:
        last = list(
            db.scalars(select(events.c.record).order_by(events.c.id.desc()).limit(100))
        )
        recent = db.execute(
            select(health)
            .where(
                health.c.symbol.in_(symbols),
                health.c.day >= str(datetime.now(UTC).date() - 365 * DAY),
            )
            .order_by(health.c.day.desc())
        ).all()
        storage = archive.days
        totals = db.execute(
            select(
                storage.c.symbol, func.sum(storage.c.size), func.max(storage.c.last)
            ).group_by(storage.c.symbol)
        )
        sizes = {r[0]: {"size": r[1], "last": r[2]} for r in totals}
    issues = []
    summary = {
        s: dict(**sizes.get(s, {}), reviews=0, checked=0, bad=0) for s in symbols
    }
    for row in recent:
        data = row.report
        agg = summary[row.symbol]
        agg["checked"] += data.get("checked", 0)
        agg["bad"] += data.get("bad", 0)
        if data["status"] == "review":
            agg["reviews"] += 1
            if len(issues) < 100:
                issues.append(dict(symbol=row.symbol, day=row.day, **data))
    disk = shutil.disk_usage(store.root / "data")
    return {
        "config": cfg.model_dump(),
        "symbols": symbols,
        "current": worker.current,
        "queued": "_once" in progress,
        "manual": worker.downloader.active,
        "logs": last,
        "issues": issues,
        "summary": summary,
        "errors": [
            v["last"] for v in progress.values() if v.get("error") and v.get("last")
        ],
        "free": disk.free,
        "total": disk.total,
    }


class Inspection(Input):
    symbol: str = Field(pattern=r"^[A-Z]{3}_[A-Z]{3}$")
    day: date
    repair: bool = False


@router.post("/inspect")
async def inspect(body: Inspection, request: Request):
    worker = request.app.state.maintenance
    if body.day.year < 2000 or body.day >= datetime.now(UTC).date():
        raise HTTPException(422, "请选择有效品种及已结束的 UTC 日期")
    await worker.idle.wait()
    if worker.current or worker.downloader.active:
        raise HTTPException(409, "下载任务正在运行")
    unit = {
        "at": int(time()),
        "kind": "audit",
        "day": str(body.day),
        "symbol": body.symbol,
    }
    worker.current = unit
    worker.idle.clear()
    try:
        async with httpx.AsyncClient() as client, worker.downloader.writing:
            result = await worker.execute(
                client,
                "audit",
                Pair(symbol=body.symbol, repair=body.repair),
                unit["day"],
                unit["at"],
            )
        log_event({**unit, **result})
        return result
    except (*oanda.READ_ERRORS, SQLAlchemyError) as exc:
        message = oanda.diagnostic(exc)
        log_event({**unit, "status": "error", "error": message})
        raise HTTPException(422, message) from None
    finally:
        worker.current = None
        worker.idle.set()


@router.post("/compare")
async def compare(request: Request):
    """Two OANDA channels, not a market-wide best price."""
    feed = request.app.state.feed
    cfg = feed.cfg
    if not cfg:
        raise HTTPException(422, "请先在行情接入配置所选品种")
    try:
        async with httpx.AsyncClient() as client:
            api = oanda.Practice(cfg, client)
            await api.discover()
            quotes = {x["symbol"]: x for x in await api.snapshot()}
        now = time()
        with feed.lock:
            if cfg != feed.cfg:
                raise HTTPException(409, "连接检查进行中")
            live = feed.fresh(now)
        result = []
        for s in cfg.symbols:
            a, b = quotes.get(s), live.get(s)
            item = {"symbol": s, "at": now}
            if a and a["active"] and b and -0.5 <= now - a["ts"] <= oanda.MAX_AGE:
                delta = abs(a["ts"] - b["ts"])
                item["skew"] = delta
                if delta <= 2:
                    v = (a["bid"] + a["ask"]) / 2
                    u = (b["bid"] + b["ask"]) / 2
                    item.update(rest=v, stream=u, delta=(u / v - 1) * 10000)
            result.append(item)
        return result
    except oanda.READ_ERRORS as exc:
        raise HTTPException(422, oanda.diagnostic(exc)) from None
