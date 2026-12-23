"""Durable FX orders. One active slot per paper account, one receipt per request."""

from sqlalchemy import JSON, Column, Float, Integer, String, Table, select, update

from . import store

orders = Table(
    "intraday_orders",
    store.schema,
    Column("book", Integer, primary_key=True),
    Column("key", String, primary_key=True),
    Column("owner", String, nullable=False, index=True),
    Column(
        "active_book", Integer, unique=True
    ),  # NULL releases the slot on completion.
    Column("submitted", Float, nullable=False),
    Column("command", JSON, nullable=False),
    Column("payload", JSON, nullable=False),
)


def active(db):
    return {
        row.book: row.payload
        for row in db.execute(select(orders).where(orders.c.active_book.is_not(None)))
    }


def receipt(owner, book, cmd):
    with store.engine.connect() as db:
        old = db.execute(
            select(orders).where(
                orders.c.owner == owner,
                orders.c.book == book,
                orders.c.key == cmd.requestId,
            )
        ).first()
    if old and cmd.action != "cancel" and old.command != cmd.model_dump():
        raise ValueError("订单编号已用于其他指令")
    return old.payload if old else None


def submit(owner, book, cmd, order):
    with store.engine.begin() as db:
        db.execute(
            orders.insert().values(
                book=book,
                key=cmd.requestId,
                owner=owner,
                active_book=book,
                submitted=order["after"],
                command=cmd.model_dump(),
                payload=order,
            )
        )


def finish(db, book, order, state, now, reason, fill=None):
    result = {**order, "state": state, "finished": now, "reason": reason, "fill": fill}
    changed = db.execute(
        update(orders)
        .where(
            orders.c.book == book,
            orders.c.key == order["requestId"],
            orders.c.active_book == book,
        )
        .values(payload=result, active_book=None)
    )
    if changed.rowcount != 1:
        raise ValueError("订单状态已变化，请刷新")
    return result


def recent(owner, book):
    with store.engine.connect() as db:
        return list(
            db.scalars(
                select(orders.c.payload)
                .where(orders.c.owner == owner, orders.c.book == book)
                .order_by(orders.c.submitted.desc(), orders.c.key.desc())
                .limit(100)
            )
        )
