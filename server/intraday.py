"""Single server process, persistent virtual positions, no external order routing."""

from copy import deepcopy
from typing import Literal

from pydantic import Field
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

from . import paper, store
from .analytics import Input
from .oanda import MAX_AGE
from .spot import money

books = Table(
    "intraday_accounts",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("payload", JSON, nullable=False),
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
        (a["day"][:16], paper.mark(a)["equity"]),
    ]


class Setup(Input):
    symbol: str = Field(pattern=r"^[A-Z]{3}_[A-Z]{3}$")
    initial: float = Field(default=100000, ge=100, le=1e9)
    fee: float = Field(default=0, ge=0, le=100000)
    financing: float = Field(default=0, ge=0, le=100)


class Order(Input):
    action: Literal["long", "short", "close"]
    terms: paper.Terms | None = None
    version: int = Field(ge=1, strict=True)


def create(owner, cfg):
    initial = money(cfg.initial)
    a = {
        "config": dict(cfg.model_dump(), kind="intraday", initial=initial),
        "balance": initial,
        "position": None,
        "day": None,
        "history": [],
        "snapshot": None,
        "peak": initial,
        "drawdown": 0,
        "version": 1,
        "trades": 0,
        "wins": 0,
        "gap": False,
    }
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


def submit(a, cmd, now):
    if a["version"] != cmd.version:
        raise ValueError("持仓已变化，请重新确认")
    if cmd.action == "close":
        if not a["position"]:
            raise ValueError("当前没有仓位")
    elif a["position"] or not cmd.terms or a["balance"] <= 0:
        raise ValueError("请确认持仓、余额和保证金参数")
    return {
        "action": cmd.action,
        "terms": cmd.terms.model_dump() if cmd.terms else None,
        "after": now,
        "until": now + MAX_AGE,
    }


def settle(a, q, order, now, gap):
    """Mark existing exposure before executing a local order at its first eligible quote."""
    if a["day"] and q["time"] <= a["day"]:
        return None, None
    fill = order and order["after"] < q["ts"] <= now + 0.5 and now <= order["until"]
    if not a["position"] and not fill:
        return None, None
    book = deepcopy(a)
    book.update(
        bid=q["bid"], ask=q["ask"], day=q["time"], mid=(q["bid"] + q["ask"]) / 2
    )
    if book["position"]:
        book["gap"] |= gap
        row = paper.check_risk(book)
        if not row and fill:
            row = paper.leave(book, "手动平仓")
        if row:
            row.update(gap=book["gap"], exitBid=q["bid"], exitAsk=q["ask"])
            book["trades"] += 1
            book["wins"] += int(row["pnl"] > 0)
            book["version"] += 1
            return book, row["reason"]
        return book, None
    try:
        paper.enter(book, order["action"], order["terms"])
    except ValueError as e:
        return None, str(e)
    p = book["position"]
    p.update(entryBid=q["bid"], entryAsk=q["ask"])
    if p["stop"] and (q["ask"] - q["bid"]) / p["price"] * 100 >= p["stop"]:
        return None, "点差已经达到止损距离，已取消开仓"
    book.update(version=book["version"] + 1, gap=False)
    return book, "做多已成交" if p["side"] == 1 else "做空已成交"


class Ledger:
    """Access is serialized by Feed.lock, including HTTP commands and price events."""

    def __init__(self):
        self.books = load()
        self.pending = {}
        self.messages = {}

    def require(self, owner, ident):
        if ident not in self.books or self.books[ident][0] != owner:
            raise LookupError("模拟账户不存在")
        return self.books[ident][1]

    def accounts(self, owner):
        return [
            {
                **a,
                **paper.mark(a),
                "id": ident,
                "pending": self.pending.get(ident, {}).get("action"),
                "message": self.messages.get(ident),
            }
            for ident, (user, a) in self.books.items()
            if user == owner
        ]

    def add(self, owner, cfg):
        ident, a = create(owner, cfg)
        self.books[ident] = (owner, a)
        return ident

    def queue(self, owner, ident, cmd, now):
        a = self.require(owner, ident)
        if ident in self.pending:
            raise ValueError("已有指令正在等待报价")
        self.pending[ident] = submit(a, cmd, now)
        self.messages[ident] = "等待下一笔有效双边报价"

    def cancel(self, symbol, reason):
        for ident in list(self.pending):
            if not symbol or self.books[ident][1]["config"]["symbol"] == symbol:
                self.pending.pop(ident)
                self.messages[ident] = reason

    def expire(self, now):
        for ident, o in list(self.pending.items()):
            if now > o["until"]:
                self.pending.pop(ident)
                self.messages[ident] = "等待报价超时，指令已取消"

    def on_price(self, q, now, gap):
        self.expire(now)
        changes = {}
        notes = {}
        for ident, (owner, old) in self.books.items():
            if old["config"]["symbol"] != q["symbol"]:
                continue
            a, note = settle(old, q, self.pending.get(ident), now, gap)
            if a:
                changes[ident] = (owner, a)
            if note:
                notes[ident] = note
        if changes:
            with store.engine.begin() as db:
                for ident, (_, a) in changes.items():
                    old = self.books[ident][1]
                    if old["day"] and old["day"][:16] != a["day"][:16]:
                        db.execute(
                            insert(equity_minutes).values(
                                book=ident,
                                minute=old["day"][:16],
                                equity=paper.mark(old)["equity"],
                            )
                        )
                    if a["history"]:
                        row = a["history"].pop()
                        db.execute(insert(deals).values(book=ident, payload=row))
                    db.execute(
                        update(books).where(books.c.id == ident).values(payload=a)
                    )
            self.books.update(changes)
        for ident, note in notes.items():
            self.pending.pop(ident, None)
            self.messages[ident] = note
