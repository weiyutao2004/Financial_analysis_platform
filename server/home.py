"""Shared, read-only OANDA quotes. No account, trade or model fields."""

import asyncio
from datetime import UTC, datetime
from time import time

import httpx
from sqlalchemy import select

from . import archive, oanda, store


async def daily(api, symbol):
    data = await api.get(
        "/instruments/" + symbol + "/candles",
        granularity="D",
        count=90,
        price="MBA",
        smooth="false",
        dailyAlignment=0,
        alignmentTimezone="UTC",
    )
    if data["instrument"] != symbol or data["granularity"] != "D":
        raise ValueError("wrong series")
    out = {}
    for c in data["candles"]:
        if not c["complete"]:
            continue
        b = oanda.candle(c)
        t = b["t"]
        if (
            t % 86400
            or t + 86400 > time()
            or not b["bid"][3] <= b["mid"][3] <= b["ask"][3]
        ):
            raise ValueError("invalid daily close")
        day = datetime.fromtimestamp(t, UTC).date().isoformat()
        if day in out:
            raise ValueError("duplicate daily close")
        out[day] = b["mid"][3]
    return out


def cached_closes(symbol):
    # Only use confirmed 23:59 UTC bars when the daily endpoint is unavailable.
    d = archive.days
    day = datetime.now(UTC).date().isoformat()
    with store.engine.connect() as db:
        rows = db.execute(
            select(d.c.day, d.c.data)
            .where(d.c.symbol == symbol, d.c.day < day)
            .order_by(d.c.day.desc())
            .limit(45)
        ).all()
    out = {}
    for key, blob in rows:
        last = archive.unpack(blob)[-1]
        if (
            last["t"] == archive.midnight(key) + 86340
            and last.get("complete")
            and last.get("official")
        ):
            out[key] = last["mid"][3]
    return out


def public(feed, hidden, stamp):
    with feed.lock:
        quotes = {}
        connected = bool(feed.last_message and stamp - feed.last_message <= 12)
        symbols = set(feed.cfg.symbols) if feed.cfg else feed.pairs.keys()
        for s in symbols - hidden:
            q = feed.quotes.get(s)
            state = "offline" if not connected else "stale"
            if connected and q and not q["active"]:
                state = "closed"
            ready = feed.prices_ok(s, stamp)
            row = {"state": "live" if ready else state}
            if q and q["active"] and q["ts"] <= stamp + 0.5:
                row.update(bid=q["bid"], ask=q["ask"], ts=q["ts"])
            quotes[s] = row
        return {"time": stamp, "pairs": quotes, "quoteAge": feed.quote_age}


class Dashboard:
    """A single cache of UTC daily closes per feed, shared across all tabs."""

    def __init__(self, feed, worker):
        self.feed = feed
        self.worker = worker
        self.source = None
        self.cache = {}
        self.expires = {}
        self.task = None
        self.version = 0

    async def stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    async def fill(self, cfg, symbols):
        async with httpx.AsyncClient() as client:
            api = oanda.Practice(cfg, client)
            for s in symbols:
                if self.feed.cfg != cfg:
                    return
                try:
                    prices = await daily(api, s)
                    if self.feed.cfg != cfg:
                        return
                    previous = self.cache.get(s, {})
                    if not prices or (previous and max(prices) < max(previous)):
                        raise ValueError("missing or regressing daily closes")
                    self.cache[s] = dict(sorted((previous | prices).items())[-90:])
                    self.version += 1
                    now = time()
                    self.expires[s] = min(
                        now + 3600, (int(now) // 86400 + 1) * 86400 + 30
                    )
                except oanda.READ_ERRORS:
                    self.expires[s] = time() + 60
                    if self.source == self.feed.cfg == cfg:
                        fallback = await asyncio.to_thread(cached_closes, s)
                        if self.source == self.feed.cfg == cfg and fallback:
                            self.cache[s] = {**fallback, **self.cache.get(s, {})}
                            self.version += 1
                await asyncio.sleep(0.2)

    async def message(self, version):
        data = await asyncio.to_thread(public, self.feed, self.worker.hidden(), time())
        cfg = self.feed.cfg
        if self.source != cfg:
            self.source = cfg
            self.cache.clear()
            self.expires.clear()
            self.version += 1
        symbols = sorted(data["pairs"].keys() - self.worker.hidden())
        data["pairs"] = {s: data["pairs"][s] for s in symbols}
        needed = [s for s in symbols if self.expires.get(s, 0) <= time()]
        if cfg and needed and (not self.task or self.task.done()):
            self.task = asyncio.create_task(self.fill(cfg, needed))
        if hidden := self.worker.hidden():
            data["hidden"] = sorted(hidden)
        key = (self.version, tuple(symbols))
        if version != key:
            data["daily"] = {s: self.cache.get(s, {}) for s in symbols}
        return data, key
