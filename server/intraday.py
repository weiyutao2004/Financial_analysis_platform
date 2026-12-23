"""Single server process, persistent virtual positions, no external order routing."""

from copy import deepcopy
from typing import Literal

from pydantic import Field, field_validator
from sqlalchemy import (
    JSON,
    Column,
    Float,
    Integer,
    String,
    Table,
    insert,
    select,
    update,
)

from . import intraday_orders as journal
from . import portfolio, store
from .analytics import Input
from .spot import money

books = Table(
    "intraday_accounts",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("payload", JSON, nullable=False),
    sqlite_autoincrement=True,
)
deals = Table(
    "intraday_deals",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("book", Integer, index=True, nullable=False),
    Column("payload", JSON, nullable=False),
)


equity_minutes = Table(
    "intraday_equity",
    store.schema,
    Column("book", Integer, primary_key=True),
    Column("minute", String, primary_key=True),
    Column("equity", Float, nullable=False),
)


def equity_series(ident, a):
    # The last mark lives in the book itself until the next active minute.
    if not a["day"]:
        return []
    with store.engine.connect() as db:
        rows = db.execute(
            select(equity_minutes.c.minute, equity_minutes.c.equity)
            .where(equity_minutes.c.book == ident)
            .order_by(equity_minutes.c.minute.desc())
            .limit(3599)
        ).all()
    return [
        *[(x.minute, x.equity) for x in reversed(rows)],
        (a["day"][:16], portfolio.totals(a)["equity"]),
    ]


SYMBOL = r"^[A-Z]{3}_[A-Z]{3}$"


class Setup(Input):
    symbol: str = Field(default="", pattern=SYMBOL)
    name: str = Field(default="", max_length=40)
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    initial: float = Field(default=10000, ge=100, le=1e9)
    leverage: int = Field(100, ge=1, le=500, strict=True)
    lotSize: int = Field(100000, ge=1000, le=1000000, strict=True)
    fee: float = Field(default=0, ge=0, le=100000)
    financing: float = Field(default=0, ge=0, le=100)
    waitMode: Literal["timed", "next"] = "timed"
    waitSeconds: int = Field(5, strict=True, ge=1, le=120)


class Order(Input):
    requestId: str = Field(pattern=r"^[A-Za-z0-9_-]{8,80}$")
    action: Literal["long", "short", "close", "cancel"]
    stop: float = Field(0, ge=0, le=99)
    take: float = Field(0, ge=0, le=99)
    symbol: str | None = Field(default=None, pattern=SYMBOL)
    ticket: int | None = Field(default=None, gt=0)
    side: int | None = Field(default=None, strict=True, ge=-1, le=1)
    lots: float | None = Field(default=None, ge=0.01, multiple_of=0.01)
    version: int = Field(ge=1, strict=True)

    @field_validator("lots")
    @classmethod
    def limit_open(cls, value, info):
        if value is not None and value > 100000 and info.data.get("action") != "close":
            raise ValueError("单笔开仓最多 100000 手")
        return value


def close_targets(a, symbol, ticket, side, lots):
    if side is not None and (side not in (-1, 1) or not symbol or ticket is not None):
        raise ValueError("按方向平仓须指定品种和方向，不能同时指定编号")
    matches = [
        p
        for p in a["positions"]
        if (ticket is None or p["ticket"] == ticket)
        and (not symbol or symbol == p["symbol"])
        and (side is None or side == p["side"])
    ]
    if not matches or (side is None and len(matches) != 1):
        raise ValueError("请指定要平仓的持仓编号或方向")
    total = sum(round(p["lots"] * 100) for p in matches)
    if lots is None or not 0 < lots <= total / 100:
        raise ValueError("平仓手数必须大于零且不超过持仓手数")
    return matches, total


def fill_close(a, order, quotes, day):
    # Stage the whole FIFO fill. A rejected split on a later ticket must
    # leave the freshly marked book and all earlier tickets untouched.
    book = deepcopy(a)
    targets, total = close_targets(
        book, order["symbol"], order["ticket"], order["side"], order["lots"]
    )
    remaining = round(order["lots"] * 100)
    partial = remaining < total
    rows = []
    for p in sorted(targets, key=lambda p: p["ticket"]):
        size = round(p["lots"] * 100)
        count = min(remaining, size)
        rows.append(
            portfolio.leave(
                book,
                p,
                quotes,
                day,
                "部分平仓" if count < size else "手动平仓",
                lots=count / 100,
            )
        )
        remaining -= count
        if not remaining:
            break
    # An additional exit fee on a split can trigger a margin call.
    forced = portfolio.risk(book, quotes, day, order["symbol"]) if partial else []
    note = "强制平仓" if forced else ("部分平仓已成交" if partial else "平仓已成交")
    return book, rows + forced, note


def create(owner, cfg):
    data = cfg.model_dump()
    if cfg.waitMode == "next":
        data["waitSeconds"] = None
    data.update(
        kind="intraday",
        initial=money(cfg.initial),
        currency=cfg.currency or cfg.symbol[4:],
    )
    a = portfolio.init(data)
    with store.engine.begin() as db:
        ident = db.execute(
            insert(books).values(owner=owner, payload=a)
        ).inserted_primary_key[0]
    return ident, a


def load():
    with store.engine.connect() as db:
        return {r.id: (r.owner, r.payload) for r in db.execute(select(books))}


def history(ident):
    with store.engine.connect() as db:
        return [
            r.payload
            for r in db.execute(
                select(deals).where(deals.c.book == ident).order_by(deals.c.id.desc())
            )
        ]


class Ledger:
    """Access is serialized by Feed.lock, including HTTP commands and price events."""

    def __init__(self):
        self.books = load()
        self.messages = {}
        self.last_request = {}
        with store.engine.connect() as db:
            self.frozen = set(db.scalars(select(store.pauses.c.owner)))
            self.pending = journal.active(db)
        for ident in self.pending:
            self.last_request[ident] = self.pending[ident]["requestId"]
            self.messages[ident] = "等待下一笔有效双边报价"

    def cancel_owner(self, db, uid, now):
        for book, order in self.pending.items():
            if self.books[book][0] == uid:
                journal.finish(db, book, order, "cancelled", now, "账户已暂停")

    def freeze(self, uid):
        self.frozen.add(uid)
        for ident, (owner, _) in self.books.items():
            if owner == uid:
                self.pending.pop(ident, None)
                self.messages.pop(ident, None)
                self.last_request.pop(ident, None)

    def drop(self, uid):
        self.freeze(uid)
        for ident in [k for k, (owner, _) in self.books.items() if owner == uid]:
            del self.books[ident]
        self.frozen.discard(uid)

    def require(self, owner, ident):
        if ident not in self.books or self.books[ident][0] != owner:
            raise LookupError("模拟账户不存在")
        return self.books[ident][1]

    def delete(self, owner, ident, version):
        a = self.require(owner, ident)
        if version != a["version"]:
            raise ValueError("账户已变更，请刷新")
        with store.engine.begin() as db:
            if (
                db.execute(
                    books.delete().where(books.c.id == ident, books.c.owner == owner)
                ).rowcount
                != 1
            ):
                raise LookupError("模拟账户不存在")
            for table in (deals, equity_minutes, journal.orders):
                db.execute(table.delete().where(table.c.book == ident))
        del self.books[ident]
        self.messages.pop(ident, None)
        self.last_request.pop(ident, None)
        self.pending.pop(ident, None)

    def accounts(self, owner, quotes):
        out = []
        for ident, (user, a) in self.books.items():
            if user != owner or owner in self.frozen:
                continue
            cfg = a["config"]
            ps = [
                {
                    **p,
                    "stale": not portfolio.convertible(
                        p["symbol"], cfg["currency"], quotes
                    ),
                }
                for p in a["positions"]
            ]
            order = self.pending.get(ident)
            # Return the same ask-side conversion used by portfolio.enter.
            # The order will be re-priced on the next eligible quote.
            conversions = {
                s: portfolio.rate(quotes, s[4:], cfg["currency"], True)
                for s in quotes
                if portfolio.convertible(s, cfg["currency"], quotes)
            }
            out.append(
                {
                    **a,
                    **portfolio.totals(a),
                    "id": ident,
                    "positions": ps,
                    "stale": any(p["stale"] for p in ps),
                    "order": order,
                    "lastRequest": self.last_request.get(ident),
                    "pending": order["action"] if order else None,
                    "tradable": list(conversions),
                    "conversions": conversions,
                    "message": self.messages.get(ident),
                }
            )
        return out

    def add(self, owner, cfg):
        ident, a = create(owner, cfg)
        self.books[ident] = (owner, a)
        return ident

    def queue(self, owner, ident, cmd, now, quotes):
        a = self.require(owner, ident)
        old = journal.receipt(owner, ident, cmd)
        if cmd.action == "cancel":
            if old and old["state"] == "cancelled":
                return old
            if not old or old["state"] != "pending":
                raise ValueError("该订单已结束或不存在")
            with store.engine.begin() as db:
                result = journal.finish(db, ident, old, "cancelled", now, "指令已撤销")
            self.pending.pop(ident, None)
            self.messages[ident] = result["reason"]
            return result
        if old:
            return old
        if a["version"] != cmd.version:
            raise ValueError("持仓已变化，请重新确认")
        if cmd.side is not None and cmd.action != "close":
            raise ValueError("仅按方向平仓时指定方向")
        if ident in self.pending:
            raise ValueError("已有指令正在等待报价")
        symbol = cmd.symbol or a["config"]["symbol"]
        ticket = cmd.ticket
        if cmd.action == "close":
            matches, _ = close_targets(a, cmd.symbol, ticket, cmd.side, cmd.lots)
            symbol = matches[0]["symbol"]
            if cmd.side is None:
                ticket = matches[0]["ticket"]
        else:
            if cmd.lots is None:
                raise ValueError("请选择开仓手数")
            if a["balance"] <= 0 or portfolio.totals(a)["free"] <= 0:
                raise ValueError("保证金超出可用资金")
            if any(
                not portfolio.convertible(p["symbol"], a["config"]["currency"], quotes)
                for p in a["positions"]
            ):
                raise ValueError("部分持仓估值已过期，暂停开仓")
        if not portfolio.convertible(symbol, a["config"]["currency"], quotes):
            raise ValueError("缺少新鲜报价或结算汇率")
        order = {
            **cmd.model_dump(),
            "state": "pending",
            "mode": a["config"]["waitMode"],
            "quoteAfter": max(now, quotes[symbol]["ts"]),
            "symbol": symbol,
            "ticket": ticket,
            "after": now,
            "until": now + a["config"]["waitSeconds"]
            if a["config"]["waitMode"] == "timed"
            else None,
        }
        journal.submit(owner, ident, cmd, order)
        self.pending[ident] = order
        self.last_request[ident] = cmd.requestId
        self.messages[ident] = "等待下一笔有效双边报价"
        return order

    def expire(self, now):
        due = {
            i: o
            for i, o in self.pending.items()
            if o["until"] is not None and now >= o["until"]
        }
        if not due:
            return
        reason = "等待报价超时，指令已取消"
        with store.engine.begin() as db:
            for ident, o in due.items():
                journal.finish(db, ident, o, "expired", now, reason)
        for ident in due:
            self.pending.pop(ident)
            self.messages[ident] = reason

    def on_price(self, q, now, gap, quotes):
        self.expire(now)
        updates = {}
        notes = {}
        completed = {}
        for ident, (owner, old) in self.books.items():
            if owner in self.frozen:
                continue
            order = self.pending.get(ident)
            fill = (
                order
                and order["symbol"] == q["symbol"]
                and order["quoteAfter"] < q["ts"]
            )
            if not old["positions"] and not fill:
                continue
            a = deepcopy(old)
            day = max(old["day"] or "", q["time"])
            rows = portfolio.risk(a, quotes, day, q["symbol"], gap)
            if rows:
                notes[ident] = rows[-1]["reason"]
                if order:
                    completed[ident] = ("cancelled", "风控优先 · " + notes[ident], None)
            elif (
                fill
                and portfolio.convertible(q["symbol"], a["config"]["currency"], quotes)
                and (
                    order["action"] == "close"
                    or not any(p["stale"] for p in a["positions"])
                )
            ):
                # Missing conversion legs are transient. Never execute using an old
                # instrument tick when only a conversion pair changes.
                try:
                    if order["version"] != a["version"]:
                        raise ValueError("持仓已变化，请重新确认")
                    if order["action"] == "close":
                        a, rows, notes[ident] = fill_close(a, order, quotes, day)
                        price = rows[0]["exit"]
                    else:
                        p = portfolio.enter(a, order, quotes, day)
                        price = p["price"]
                        notes[ident] = "做多已成交" if p["side"] == 1 else "做空已成交"
                    completed[ident] = (
                        "filled",
                        notes[ident],
                        {
                            "price": price,
                            "ts": q["ts"],
                            "bid": q["bid"],
                            "ask": q["ask"],
                        },
                    )
                except ValueError as e:
                    notes[ident] = str(e)
                    completed[ident] = ("rejected", str(e), None)
            if not old["positions"] and not a["positions"]:
                continue
            a["day"] = day
            if not any(p.get("stale") for p in a["positions"]):
                portfolio.record(a)
            updates[ident] = (owner, a, rows)
        # Release the slot in the same commit as the ledger and executions.
        if updates or completed:
            with store.engine.begin() as db:
                for ident, (state, reason, fill_info) in completed.items():
                    journal.finish(
                        db, ident, self.pending[ident], state, now, reason, fill_info
                    )
                for ident, (_, a, rows) in updates.items():
                    prev = self.books[ident][1]
                    if (
                        prev["day"]
                        and prev["day"][:16] != a["day"][:16]
                        and not any(p.get("stale") for p in prev["positions"])
                    ):
                        db.execute(
                            insert(equity_minutes).values(
                                book=ident,
                                minute=prev["day"][:16],
                                equity=portfolio.totals(prev)["equity"],
                            )
                        )
                    for row in rows:
                        db.execute(insert(deals).values(book=ident, payload=row))
                    db.execute(
                        update(books).where(books.c.id == ident).values(payload=a)
                    )
            for ident, (owner, a, _) in updates.items():
                self.books[ident] = owner, a
        for ident in completed:
            self.pending.pop(ident, None)
        self.messages.update(notes)
