"""OANDA Practice collector, M1 cache and user-scoped paper trading."""

import asyncio
import threading
from contextlib import suppress
from time import time

import httpx
from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import JSON, Column, Integer, String, Table, delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import SQLAlchemyError

from . import intraday, oanda, store

FEED_ERRORS = (*oanda.READ_ERRORS, SQLAlchemyError)
router = APIRouter(prefix="/api/live")
minutes = Table(
    "oanda_minutes",
    store.schema,
    Column("symbol", String, primary_key=True),
    Column("stamp", Integer, primary_key=True),
    Column("payload", JSON, nullable=False),
)


quote_policy = Table(
    "fx_quote_policy",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("seconds", Integer, nullable=False),
)


def read_bars(symbol):
    with store.engine.connect() as db:
        data = db.scalars(
            select(minutes.c.payload)
            .where(minutes.c.symbol == symbol)
            .order_by(minutes.c.stamp.desc())
            .limit(oanda.WINDOW)
        ).all()
    return {b["t"]: b for b in reversed(data)}


def save_bars(symbol, rows):
    if not rows:
        return
    with store.engine.begin() as db:
        stmt = (pg_insert if db.dialect.name == "postgresql" else sqlite_insert)(
            minutes
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["symbol", "stamp"], set_={"payload": stmt.excluded.payload}
        )
        db.execute(
            stmt, [{"symbol": symbol, "stamp": b["t"], "payload": b} for b in rows]
        )
        cutoff = max(b["t"] for b in rows) - 30 * 86400
        db.execute(
            delete(minutes).where(minutes.c.symbol == symbol, minutes.c.stamp < cutoff)
        )


def update_bar(bar, q):
    stamp = int(q["ts"] // 60) * 60
    values = {"bid": q["bid"], "ask": q["ask"], "mid": (q["bid"] + q["ask"]) / 2}
    if not bar or bar["t"] != stamp:
        return {
            "t": stamp,
            "complete": False,
            "official": False,
            "count": 1,
            **{k: [v] * 4 for k, v in values.items()},
        }
    result = {**bar, "count": bar["count"] + 1}
    for k, v in values.items():
        op, hi, lo, _ = bar[k]
        result[k] = [op, max(hi, v), min(lo, v), v]
    return result


class Feed:
    def __init__(self):
        self.lock = threading.RLock()
        with store.engine.connect() as db:
            self.quote_age = (
                db.scalar(select(quote_policy.c.seconds).where(quote_policy.c.id == 1))
                or 30
            )
        self.ledger = intraday.Ledger()
        self.ledger.expire(time())
        self.error = ""
        try:
            self.cfg = oanda.settings()
        except oanda.READ_ERRORS as e:
            self.cfg = None
            self.error = oanda.diagnostic(e)
        self.pairs = {}
        self.quotes = {}
        self.ready = set()
        self.last_message = 0
        self.bars = {}
        self.rev = {}
        self.history_errors = {}
        # Allow a read-only chart during reconnect, never a cached trade price.
        if self.cfg:
            for symbol in self.cfg.symbols:
                cached = read_bars(symbol)
                if cached:
                    self.bars[symbol] = cached
                    self.rev[symbol] = 1
        self.task = None
        self.reconnects = 0

    def start(self):
        if self.cfg:
            self.task = asyncio.create_task(self.run())

    async def stop(self):
        if self.task:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task
        self.disconnect("服务已暂停")

    def discover(self, pairs):
        with self.lock:
            for symbol in pairs:
                if symbol not in self.bars:
                    self.bars[symbol] = read_bars(symbol)
                    self.rev[symbol] = 1
            self.pairs = pairs

    def disconnect(self, error):
        with self.lock:
            self.error = error
            self.ready.clear()
            self.last_message = 0
            self.ledger.expire(time())

    def expire_orders(self):
        with self.lock:
            self.ledger.expire(time())

    def refresh(self, symbol, bars):
        # Provider-completed candles replace sampled live ones. Never replay
        # a historical high/low as a trade against an open position.
        with self.lock:
            if not bars:
                raise oanda.FeedError("该品种没有可用的分钟线")
            data = self.bars[symbol]
            changes = {
                b["t"]: b for b in bars if b["complete"] and data.get(b["t"]) != b
            }
            save_bars(symbol, changes.values())
            if changes:
                data.update(changes)
                self.trim(symbol)
                self.rev[symbol] += 1
            self.history_errors.pop(symbol, None)

    def trim(self, symbol):
        data = self.bars[symbol]
        if len(data) > oanda.WINDOW:
            for stamp in sorted(data)[: -oanda.WINDOW]:
                data.pop(stamp)

    def set_quote_age(self, seconds):
        with self.lock:
            with store.engine.begin() as db:
                stmt = (
                    pg_insert if db.dialect.name == "postgresql" else sqlite_insert
                )(quote_policy)
                db.execute(
                    stmt.values(id=1, seconds=seconds).on_conflict_do_update(
                        index_elements=["id"], set_={"seconds": seconds}
                    )
                )
            self.quote_age = seconds

    def prices_ok(self, symbol, now):
        q = self.quotes.get(symbol)
        return bool(
            q
            and symbol in self.ready
            and now - self.last_message <= 12
            and q["active"]
            and -0.5 <= now - q["ts"] <= self.quote_age
        )

    def ingest(self, q, now=None, stream=True):
        with self.lock:
            now = time() if now is None else now
            self.ledger.expire(now)
            if stream:
                if now - self.last_message > 12:
                    self.ready.clear()
                self.last_message = now
                self.error = ""
            if not q:
                return
            s = q["symbol"]
            prev = self.quotes.get(s)
            if s not in self.pairs or (prev and prev["ts"] > q["ts"]):
                return
            if q["ts"] > now + 0.5:
                self.ready.discard(s)
                self.error = "服务器时钟或报价时间异常，请检查时间同步"
                return
            if not stream or not q["active"] or now - q["ts"] > self.quote_age:
                self.quotes[s] = q
                self.ready.discard(s)
                return
            if prev and prev["ts"] == q["ts"] and s in self.ready:
                return
            gap = (
                s not in self.ready or not prev or q["ts"] - prev["ts"] > self.quote_age
            )
            data = self.bars[s]
            stamp = int(q["ts"] // 60) * 60
            existing = data.get(stamp)
            if not existing or not existing["complete"]:
                last = max(data, default=None)
                if last is not None and last < stamp and not data[last]["complete"]:
                    save_bars(s, [data[last]])
                if not existing:
                    self.rev[s] += 1
                data[stamp] = update_bar(existing, q)
                self.trim(s)
            self.quotes[s] = q
            self.ready.add(s)
            self.ledger.on_price(q, now, gap, self.fresh(now))

    def fresh(self, now):
        return {k: v for k, v in self.quotes.items() if self.prices_ok(k, now)}

    def status(self, owner, now=None):
        with self.lock:
            now = time() if now is None else now
            self.ledger.expire(now)
            pairs = {}
            for s in self.pairs or self.bars:
                info = self.pairs.get(
                    s,
                    {
                        "digits": 3 if s.endswith("_JPY") else 5,
                        "pip": 0.01 if s.endswith("_JPY") else 0.0001,
                    },
                )
                data = self.bars[s]
                bar = data.get(max(data, default=None))
                pairs[s] = {
                    **info,
                    "quote": self.quotes.get(s),
                    "tradable": self.prices_ok(s, now),
                    "last": bar,
                    "cached": s not in self.pairs,
                    "revision": self.rev[s],
                    "issue": self.history_errors.get(s)
                    if s in self.pairs
                    else "仅读取本机缓存，等待 OANDA 账户和品种验证",
                }
            return {
                "quoteAge": self.quote_age,
                "configured": bool(self.cfg),
                "connected": bool(self.last_message and now - self.last_message <= 12),
                "error": self.error,
                "pairs": pairs,
                "time": now,
                "reconnects": self.reconnects,
                "unsupported": [
                    s for s in self.cfg.symbols if self.pairs and s not in self.pairs
                ]
                if self.cfg
                else [],
                "accounts": self.ledger.accounts(owner, self.fresh(now)),
            }

    def place(self, owner, ident, cmd):
        with self.lock:
            self.ledger.require(owner, ident)
            now = time()
            self.ledger.expire(now)
            return self.ledger.queue(owner, ident, cmd, now, self.fresh(now))

    async def backfill(self, api):
        deep = set(api.pairs)
        while True:
            for s in api.pairs:
                try:
                    rows = await api.candles(s, oanda.WINDOW if s in deep else 15)
                    await asyncio.to_thread(self.refresh, s, rows)
                    deep.discard(s)
                except FEED_ERRORS as exc:
                    self.history_errors[s] = oanda.diagnostic(exc)
                    deep.add(s)
                await asyncio.sleep(0.2)
            await asyncio.sleep(62 - time() % 60)

    async def consume(self, api):
        await asyncio.to_thread(self.discover, await api.discover())
        history = asyncio.create_task(self.backfill(api))
        try:
            for q in await api.snapshot():
                self.ingest(q, stream=False)
            async for q in api.stream():
                await asyncio.to_thread(self.ingest, q)
        finally:
            history.cancel()
            with suppress(asyncio.CancelledError):
                await history

    async def run(self):
        delay = 2
        async with httpx.AsyncClient() as client:
            while True:
                try:
                    await self.consume(oanda.Practice(self.cfg, client))
                except FEED_ERRORS as exc:
                    if self.last_message:
                        delay = 2
                    self.disconnect(oanda.diagnostic(exc))
                    self.reconnects += 1
                    await asyncio.sleep(delay)
                    delay = min(60, delay * 2)


@router.get("/status")
def status(request: Request):
    return request.app.state.feed.status(request.state.user)


@router.get("/bars/{symbol}")
def history(symbol: str, request: Request):
    feed = request.app.state.feed
    with feed.lock:
        if symbol not in feed.bars:
            raise HTTPException(404, "行情尚未就绪")
        return [b for _, b in sorted(feed.bars[symbol].items())]


@router.post("/accounts")
def create(cfg: intraday.Setup, request: Request):
    feed = request.app.state.feed
    with feed.lock:
        if not cfg.symbol:
            cfg.symbol = next(iter(feed.pairs), "")
        if cfg.currency and cfg.currency not in {
            ccy for s in feed.pairs for ccy in s.split("_")
        }:
            raise HTTPException(422, "请选择已订阅的结算币种")
        if cfg.symbol not in feed.pairs:
            raise HTTPException(422, "请选择账户已支持的货币对")
        return {"id": feed.ledger.add(request.state.user, cfg)}


@router.delete("/accounts/{ident}")
def remove(ident: int, version: int, request: Request):
    feed = request.app.state.feed
    with feed.lock:
        try:
            feed.ledger.delete(request.state.user, ident, version)
        except LookupError as e:
            raise HTTPException(404, "找不到模拟账户") from e
        except ValueError as e:
            raise HTTPException(409, str(e)) from e
    return {"ok": True}


@router.post("/accounts/{ident}")
def place(ident: int, cmd: intraday.Order, request: Request):
    try:
        order = request.app.state.feed.place(request.state.user, ident, cmd)
    except LookupError as e:
        raise HTTPException(404, "找不到模拟账户") from e
    except ValueError as e:
        raise HTTPException(409, str(e)) from e
    return {"queued": order["state"] == "pending", "order": order}


@router.get("/accounts/{ident}/orders")
def order_log(ident: int, request: Request):
    feed = request.app.state.feed
    uid = request.state.user
    with feed.lock:
        try:
            feed.ledger.require(uid, ident)
        except LookupError as e:
            raise HTTPException(404, "找不到模拟账户") from e
        feed.ledger.expire(time())
        return intraday.journal.recent(uid, ident)


@router.get("/accounts/{ident}/trades")
def trades(ident: int, request: Request):
    feed = request.app.state.feed
    with feed.lock:
        try:
            feed.ledger.require(request.state.user, ident)
        except LookupError as e:
            raise HTTPException(404, "找不到模拟账户") from e
        return intraday.history(ident)


@router.get("/accounts/{ident}/equity")
def equity(ident: int, request: Request):
    feed = request.app.state.feed
    with feed.lock:
        try:
            a = feed.ledger.require(request.state.user, ident)
        except LookupError as e:
            raise HTTPException(404, "找不到模拟账户") from e
        return intraday.equity_series(ident, a)
