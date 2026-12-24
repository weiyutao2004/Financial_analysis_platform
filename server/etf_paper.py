"""Personal CNY accounts. An order is a single next-open portfolio rebalance."""

from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from sqlalchemy import JSON, Column, Integer, String, Table, func, select, update

from . import accounts, etf, store
from . import etf_features as ft
from .analytics import Input
from .etf_backtest import Ledger, Strategy, signal

router = APIRouter(prefix="/api/etf-paper")
books = Table(
    "etf_paper",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("revision", Integer, nullable=False),
    Column("payload", JSON, nullable=False),
    sqlite_autoincrement=True,
)
SH = timezone(timedelta(hours=8))


class Open(Strategy):
    name: str = Field(min_length=1, max_length=40)
    mode: Literal["replay", "daily"] = "replay"


class Action(Input):
    revision: int = Field(ge=1)
    op: Literal["advance", "manual", "rule", "cancel"]
    steps: int = Field(1, ge=1, le=250)
    weights: dict[str, float] = Field(default_factory=dict, max_length=8)


def fresh(cfg):
    obj = etf.read()
    if any(c not in obj["quotes"] for c in cfg.versions):
        raise ValueError("行情未维护")
    snaps = store.versions()
    return cfg.model_copy(
        update={
            "versions": {c: obj["quotes"][c]["version"] for c in cfg.versions},
            "snapshot": snaps[0]["id"] if snaps else None,
        }
    )


def record(a, book, d, today, cfg):
    prices = {c: b["c"] for c, b in today.items()}
    previous = a["series"][-1]["nav"] if a["series"] else cfg.capital
    due = sum(v for _, v in book.due)
    value = sum(prices[k] * v for k, v in book.positions.items())
    if abs(book.nav - book.cash - value - due) > 0.0001:
        raise ValueError("账户对账失败")
    a["series"].append(
        {
            "d": d,
            "prices": prices,
            "positions": book.positions.copy(),
            "cash": book.cash,
            "nav": book.nav,
            "market": value,
            "due": due,
            "income": book.income,
            "fees": book.fees,
            "impact": book.impact,
            "pnl": book.nav - cfg.capital,
            "change": book.nav - previous,
            "dd": book.dd,
            "versions": cfg.versions,
        }
    )
    a["last"] = {c: {k: b[k] for k in ("c", "v")} for c, b in today.items()}
    a["day"] = d


def save_book(a, book):
    a["ledger"] = {k: v for k, v in vars(book).items() if k != "cfg"}


def initialize(cfg):
    if (
        cfg.end
        or cfg.testFrom
        or cfg.estimates
        or cfg.benchmark not in cfg.versions
        or not set(cfg.weights) <= cfg.versions.keys()
        or (cfg.defensive and cfg.defensive not in cfg.versions)
        or min(cfg.weights.values()) < 0
        or not 0 < sum(cfg.weights.values()) <= 100
        or len(cfg.versions) > 8
    ):
        raise ValueError("请检查品种及规则仓位")
    if cfg.mode == "daily":
        cfg = fresh(cfg)
    data, days, _ = etf.inputs(cfg)
    end = min(max(b) for b in data.values())
    start = (
        str(cfg.start or max(min(b) for b in data.values()))
        if cfg.mode == "replay"
        else end
    )
    d = next((d for d in days if start <= d <= end), None)
    if not d or any(d not in b for b in data.values()):
        raise ValueError("起始交易日缺少行情")
    if cfg.mode == "daily" and any(max(b) != d for b in data.values()):
        raise ValueError("各品种最新行情日期不一致")
    book = Ledger(cfg, data)
    a = {
        "config": cfg.model_dump(mode="json"),
        "series": [],
        "signals": [],
        "created": accounts.now(),
        "calendar": days if cfg.mode == "replay" else [],
        "hold": "",
    }
    record(a, book, d, {c: b[d] for c, b in data.items()}, cfg)
    save_book(a, book)
    return a


def late(stamp, d):
    return datetime.fromisoformat(stamp).astimezone(SH) >= datetime.fromisoformat(
        d + "T09:15:00+08:00"
    )


def simulate(a, cmd, *, prepared=None):
    cfg = Open.model_validate(a["config"])
    daily = cfg.mode == "daily"
    if daily:
        cfg = prepared[0] if prepared else fresh(cfg)
    book = Ledger(cfg, cfg.versions)
    vars(book).update(a["ledger"])
    if cmd.op == "cancel":
        if not book.pending:
            raise ValueError("暂无待执行指令")
        if daily:
            # Don't let a user observe a subsequent open and then retract the order.
            next_day = datetime.fromisoformat(a["day"]) + timedelta(days=1)
            while next_day.weekday() >= 5:
                next_day += timedelta(days=1)
            if late(accounts.now(), next_day.date().isoformat()):
                raise ValueError("已过撤单时限，请先同步行情")
        a["signals"][-1]["state"] = "cancelled"
        book.pending = None
    else:
        data, days, curves = prepared[1] if prepared else etf.inputs(cfg)
        if not daily:
            days = a["calendar"]
        d = a["day"]
        end = min(max(b) for b in data.values())
        after = [t for t in days if d < t <= end]
        now = accounts.now()
        if cmd.op == "advance":
            a["hold"] = ""
            if (
                daily
                and after
                and any(
                    d not in b or b[d]["c"] != a["last"][c]["c"]
                    for c, b in data.items()
                )
            ):
                raise ValueError("上次估值日行情缺失或修订，请核对后重建账户")
            for t in after[: len(after) if daily else cmd.steps]:
                today = {c: b.get(t) for c, b in data.items()}
                invalid = next(
                    (c for c, b in today.items() if not b or b["flags"]), None
                )
                if invalid:
                    a["hold"] = f"{invalid} {t} 行情缺失或事件待核"
                    break
                pending = a["signals"][-1] if book.pending else None
                if pending and pending.get("locked") and pending.get("executeOn") != t:
                    raise ValueError("锁定日期与交易日不一致，请核对缺失行情")
                if pending and daily and late(pending["at"], t):
                    pending["state"] = "expired"
                    book.pending = None
                before = len(book.orders)
                book.open(t, today, a["last"])
                if pending and pending["state"] == "pending":
                    pending.update(
                        state="filled" if len(book.orders) > before else "unfilled",
                        trades=len(book.orders) - before,
                    )
                record(a, book, t, today, cfg)
            if not after:
                raise ValueError("暂无新的共同交易日")
        else:
            if book.pending:
                raise ValueError("请先撤销上次指令")
            if daily and (
                any(max(b) != d for b in data.values())
                or any(b[d]["c"] != a["last"][c]["c"] for c, b in data.items())
            ):
                raise ValueError("行情已更新或修订，请先核对账户")
            detail = {}
            if cmd.op == "manual":
                if (
                    not cmd.weights
                    or not cmd.weights.keys() <= cfg.versions.keys()
                    or min(cmd.weights.values()) < 0
                    or sum(cmd.weights.values()) > 100
                ):
                    raise ValueError("目标仓位需在 0 至 100% 之间")
                target = {k: v / 100 for k, v in cmd.weights.items()}
            elif cmd.op == "rule":
                i = days.index(d)
                if cfg.rule in ("momentum", "liquidity") and any(
                    not ft.clean(
                        [data[c].get(t) for t in days[max(0, i - cfg.lookback) : i + 1]]
                    )
                    for c in cfg.weights
                ):
                    raise ValueError("规则回看窗口缺数或事件待核")
                target, known, v = signal(cfg, days, i, data, curves)
                if target is None:
                    raise ValueError("规则所需历史不足")
                detail = {
                    "known": known,
                    "score": v,
                    "rule": cfg.rule,
                    "snapshot": cfg.snapshot,
                }
            if daily:
                now = accounts.now()
            book.pending = (d, target)
            a["signals"].append(
                {
                    "d": d,
                    "at": now,
                    "kind": cmd.op,
                    "versions": cfg.versions,
                    "target": target,
                    "state": "pending",
                    **detail,
                }
            )
    save_book(a, book)


def response(row):
    return {
        "id": row.id,
        "revision": row.revision,
        **{k: v for k, v in row.payload.items() if k not in ("calendar", "last")},
    }


def find(uid, ident):
    with store.engine.connect() as db:
        row = db.execute(
            select(books).where(books.c.id == ident, books.c.owner == uid)
        ).first()
        if not row:
            raise HTTPException(404, "账户不存在")
        return row


@router.get("")
def listing(request: Request):
    from .automation import deployments

    with store.engine.connect() as db:
        attached = {
            d.book: {"job": d.config["job"], "active": d.active}
            for d in db.execute(
                select(
                    deployments.c.book, deployments.c.config, deployments.c.active
                ).where(deployments.c.owner == request.state.user)
            )
            if d.config.get("source") == "python"
        }
        return [
            {
                "id": r.id,
                "revision": r.revision,
                "name": r.payload["config"]["name"],
                "mode": r.payload["config"]["mode"],
                "day": r.payload["day"],
                "nav": r.payload["ledger"]["nav"],
                "symbols": list(r.payload["config"]["versions"]),
                "strategy": attached.get(r.id),
                "pending": bool(r.payload["ledger"]["pending"]),
            }
            for r in db.execute(
                select(books)
                .where(books.c.owner == request.state.user)
                .order_by(books.c.id.desc())
            )
        ]


@router.post("")
def create(body: Open, request: Request):
    uid = request.state.user
    try:
        a = initialize(body)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    with store.engine.begin() as db:
        if (
            db.scalar(
                select(func.count()).select_from(books).where(books.c.owner == uid)
            )
            >= 50
        ):
            raise HTTPException(429, "账户数量已达上限")
        ident = db.execute(
            books.insert().values(owner=uid, revision=1, payload=a)
        ).inserted_primary_key[0]
    return response(find(uid, ident))


@router.get("/datasets")
def directory():
    """Instruments and rate snapshots needed for a manual practice account."""
    return {**etf.index(), "snapshots": store.versions()}


@router.get("/{ident}")
def detail(ident: int, request: Request):
    return response(find(request.state.user, ident))


@router.delete("/{ident}")
def remove(ident: int, version: int, request: Request):
    from . import automation, studio

    uid = request.state.user
    # Serialize with activation. Take the plan lock before the book, as in
    # automation.persist. A late worker must match an active plan to write.
    with studio.mutations, store.engine.begin() as db:
        owned = (books.c.owner == uid) & (books.c.id == ident)
        dep = automation.current(db, uid, ident)
        if dep and dep.config.get("run"):
            from .local_live import find as find_run
            from .local_live import finish

            finish(db, find_run(db, uid, dep.config["run"]))
        for table in (automation.deployments, automation.events):
            db.execute(
                table.delete().where(table.c.book == ident, table.c.owner == uid)
            )
        if (
            db.execute(
                books.delete().where(owned, books.c.revision == version)
            ).rowcount
            != 1
        ):
            if db.scalar(select(books.c.id).where(owned)):
                raise HTTPException(409, "账户已变更，请刷新")
            raise HTTPException(404, "账户不存在")
    return {"ok": True}


@router.post("/{ident}")
def action(ident: int, body: Action, request: Request):
    from . import automation

    uid = request.state.user
    row = find(uid, ident)
    with store.engine.connect() as db:
        automation.guard_manual(db, uid, ident, row.payload, body.op)
    if row.revision != body.revision:
        raise HTTPException(409, "账户已变更，请刷新")
    try:
        simulate(row.payload, body)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    with store.engine.begin() as db:
        if (
            db.execute(
                update(books)
                .where(
                    books.c.id == ident,
                    books.c.owner == uid,
                    books.c.revision == body.revision,
                )
                .values(revision=body.revision + 1, payload=row.payload)
            ).rowcount
            != 1
        ):
            raise HTTPException(409, "账户已变更，请刷新")
        dep = automation.current(db, uid, ident)
        if dep and dep.config.get("run"):
            from .local_live import record as journal_record

            journal_record(db, uid, dep.config["run"], row.payload, True, None)
    return response(find(uid, ident))
