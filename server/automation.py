"""Durable ETF paper plans. One decision and one atomic book revision per session."""

import logging
from datetime import date, datetime, timedelta
from threading import Lock
from typing import Literal

import QuantLib as ql
from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from sqlalchemy import (
    JSON,
    Boolean,
    Column,
    Integer,
    String,
    Table,
    func,
    select,
    update,
)

from . import accounts, etf, store, studio
from . import etf_features as ft
from . import etf_paper as paper
from . import strategy_runner as runner
from .analytics import Input

router = APIRouter(prefix="/api")
# Single-process server. Bound concurrent sandboxes across HTTP checks and timer runs.
_dispatch = Lock()
logger = logging.getLogger(__name__)
deployments = Table(
    "etf_deployments",
    store.schema,
    Column("book", Integer, primary_key=True, autoincrement=False),
    Column("owner", String, index=True, nullable=False),
    Column("revision", Integer, nullable=False),
    Column("active", Boolean, nullable=False),
    Column("config", JSON, nullable=False),
    Column("history", JSON, nullable=False),
    Column("message", String, nullable=False),
)
events = Table(
    "etf_session_decisions",
    store.schema,
    Column("book", Integer, primary_key=True),
    Column("day", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("details", JSON, nullable=False),
)


class Setup(Input):
    mode: Literal["observe", "auto"] = "observe"
    source: Literal["rule", "python", "local"] = "rule"
    run: str | None = None
    job: int | None = Field(None, ge=1, le=2147483647)
    frequency: int = Field(5, ge=1, le=250)
    limit: float = Field(80, gt=0, le=100)
    reserve: float = Field(5, ge=0, le=100)
    drawdown: float = Field(10, gt=0, le=100)
    turnover: float = Field(200, gt=0, le=200)


def session(d):
    return ql.China(ql.China.SSE).isBusinessDay(ql.Date(d.day, d.month, d.year))


def following(d):
    t = date.fromisoformat(d) + timedelta(days=1)
    while not session(t):
        t += timedelta(days=1)
    return t.isoformat()


def validate(db, uid, setup, a):
    if setup.source == "local":
        from .local_live import validate_local

        return validate_local(db, uid, setup, a)
    cfg = studio.require(
        db, uid, setup.mode, *(["python"] if setup.source == "python" else [])
    )
    if setup.source == "python":
        if not setup.job:
            raise HTTPException(422, "请选择已测试策略")
        job = studio.find(db, uid, setup.job)
        if (
            job.status != "complete"
            or not job.plan["versions"].keys() <= a["config"]["versions"].keys()
            or job.plan["end"] > a["day"]
        ):
            raise HTTPException(422, "策略未完成、日期或品种不匹配")
        setup.frequency = job.report["validation"]["spec"]["every"]
    elif setup.job is not None:
        raise HTTPException(422, "账户规则无需策略编号")
    return cfg


def current(db, uid, ident):
    return db.execute(
        select(deployments).where(
            deployments.c.book == ident, deployments.c.owner == uid
        )
    ).first()


@router.get("/automation/{ident}")
def state(ident: int, request: Request):
    uid = request.state.user
    paper.find(uid, ident)
    with store.engine.connect() as db:
        dep = current(db, uid, ident)
        if not studio.effective(db, uid).research:
            # Manual accounts need the lock state, never a strategy or its logs.
            return {
                "active": bool(dep and dep.active),
                "config": None,
                "message": "",
                "events": [],
                "history": [],
            }
        recent = list(
            db.scalars(
                select(events.c.details)
                .where(events.c.book == ident, events.c.owner == uid)
                .order_by(events.c.day.desc())
                .limit(60)
            )
        )
        return {
            "active": bool(dep and dep.active),
            "config": dep.config if dep else None,
            "history": dep.history if dep else [],
            "message": dep.message if dep else "",
            "events": recent,
        }


@router.post("/automation/{ident}")
def deploy(ident: int, body: Setup, request: Request):
    uid = request.state.user
    if body.source == "local" or body.run:
        raise HTTPException(422, "请从本地策略启用")
    row = paper.find(uid, ident)
    a = row.payload
    if a["config"]["mode"] != "daily" or a["ledger"]["pending"]:
        raise HTTPException(409, "仅支持没有待执行计划的最新日线账户")
    with studio.mutations, store.engine.begin() as db:
        grants = validate(db, uid, body, a)
        dep = current(db, uid, ident)
        if dep and dep.config.get("run"):
            raise HTTPException(409, "请先停止本地实测")
        if dep and dep.active:
            raise HTTPException(409, "请先暂停当前策略")
        if (
            db.scalar(
                select(func.count())
                .select_from(deployments)
                .where(deployments.c.owner == uid, deployments.c.active)
            )
            >= grants.slots
        ):
            raise HTTPException(429, "部署已达上限")
        if (
            db.execute(
                update(paper.books)
                .where(
                    paper.books.c.owner == uid,
                    paper.books.c.id == ident,
                    paper.books.c.revision == row.revision,
                )
                .values(revision=row.revision + 1)
            ).rowcount
            != 1
        ):
            raise HTTPException(409, "请刷新账户")
        values = {
            "active": True,
            "config": body.model_dump(),
            "message": "已启用，等待检查",
            "revision": dep.revision + 1 if dep else 1,
            "history": (
                [*dep.history, {"at": accounts.now(), "config": dep.config}][-20:]
                if dep
                else []
            ),
        }
        if dep:
            db.execute(
                update(deployments)
                .where(deployments.c.book == ident, deployments.c.owner == uid)
                .values(**values)
            )
        else:
            db.execute(deployments.insert().values(book=ident, owner=uid, **values))
    return {"ok": True}


@router.post("/automation/{ident}/pause")
def pause(ident: int, request: Request):
    with store.engine.begin() as db:
        if not db.execute(
            update(deployments)
            .where(
                deployments.c.book == ident, deployments.c.owner == request.state.user
            )
            .values(
                active=False,
                revision=deployments.c.revision + 1,
                message="已暂停，新指令停止，已锁定计划仍按原规则结算",
            )
        ).rowcount:
            raise HTTPException(404, "计划不存在")
    return {"ok": True}


def guard_manual(db, uid, ident, a, op):
    dep = current(db, uid, ident)
    if dep and dep.active:
        raise HTTPException(409, "自动运行中，手动操作前请先暂停")
    if dep and dep.config.get("run") and op != "advance":
        raise HTTPException(409, "手动交易前请停止本地策略")
    if op == "cancel" and a["ledger"]["pending"] and a["signals"][-1].get("locked"):
        raise HTTPException(409, "自动计划已锁定，不可撤销")


def risk(a, target, setup):
    book = a["ledger"]
    if book["dd"] <= -setup.drawdown / 100:
        return "触发回撤限制"
    if target is None:
        return ""
    if (
        max(target.values(), default=0) > setup.limit / 100 + 1e-9
        or sum(target.values()) > 1 - setup.reserve / 100 + 1e-9
    ):
        return "仓位或现金预留超限"
    turn = sum(
        abs(target.get(c, 0) - q * a["last"][c]["c"] / book["nav"])
        for c, q in book["positions"].items()
    )
    if turn > setup.turnover / 100 + 1e-9:
        return "换手超限"
    return ""


def persist(dep, row, changed, message, event=None, stop=False):
    uid = dep.owner
    with store.engine.begin() as db:
        if db.scalar(select(store.pauses.c.owner).where(store.pauses.c.owner == uid)):
            return
        if event or changed:
            validate(db, uid, Setup.model_validate(dep.config), row.payload)
            if (
                event
                and event["state"] == "locked"
                and paper.late(accounts.now(), event["next"])
            ):
                return
        if (
            db.execute(
                update(deployments)
                .where(
                    deployments.c.book == dep.book,
                    deployments.c.owner == uid,
                    deployments.c.revision == dep.revision,
                    deployments.c.active,
                )
                .values(message=message, active=not stop, revision=dep.revision + 1)
            ).rowcount
            != 1
        ):
            return
        if (
            changed
            and db.execute(
                update(paper.books)
                .where(
                    paper.books.c.owner == uid,
                    paper.books.c.id == dep.book,
                    paper.books.c.revision == row.revision,
                )
                .values(payload=row.payload, revision=row.revision + 1)
            ).rowcount
            != 1
        ):
            raise HTTPException(409, "账户已变更")
        if event:
            db.execute(
                events.insert().values(
                    book=dep.book, day=event["day"], owner=uid, details=event
                )
            )

        if dep.config.get("run") and (changed or event):
            from .local_live import record

            record(db, uid, dep.config["run"], row.payload, changed, event)
    return True


def advance(row, a, days, prepared):
    _cfg, (data, _, _) = prepared
    complete = set.intersection(*(set(b) for b in data.values()))
    # Add the exchange calendar to the union of observed dates before posting any fill.
    d = a["day"]
    while d < days:
        d = following(d)
        if d not in complete and d <= days:
            raise ValueError(f"{d} 交易日行情缺失")
    paper.simulate(
        a,
        paper.Action(op="advance", revision=row.revision),
        prepared=prepared,
    )


def tick(dep, row, submission=None):
    a = row.payload
    uid = dep.owner
    setup = Setup.model_validate(dep.config)

    def check():
        with store.engine.connect() as db:
            live = current(db, uid, row.id)
            if not live or not live.active or live.revision != dep.revision:
                raise HTTPException(409, "运行已取消")
            validate(db, uid, setup, a)

    check()
    stamp = accounts.now()
    now = datetime.fromisoformat(stamp).astimezone(paper.SH)
    cfg = paper.fresh(paper.Open.model_validate(a["config"]))
    inputs = etf.inputs(cfg)
    data, days, _ = inputs
    end = min(max(v) for v in data.values())
    if end > str(now.date()) or (end == str(now.date()) and now.hour < 15):
        raise ValueError("收盘前等待日线确认")
    progressed = end > a["day"]
    if progressed:
        missed = None
        if setup.run and not a["ledger"]["pending"]:
            with store.engine.connect() as db:
                previous = db.scalar(
                    select(events.c.day).where(
                        events.c.owner == uid,
                        events.c.book == row.id,
                        events.c.day == a["day"],
                    )
                )
            if not previous:
                missed = {
                    "day": a["day"],
                    "next": following(a["day"]),
                    "at": stamp,
                    "config": dep.config,
                    "state": "missed",
                }
        advance(row, a, end, (cfg, inputs))
        if a["hold"]:
            raise ValueError(a["hold"])
        # Post the locked fills even if the next signal subsequently fails.
        persist(dep, row, True, "已同步日线", missed)
        return True
    d = a["day"]
    if a["ledger"]["pending"]:
        return False
    cond = (events.c.book == row.id) & (events.c.owner == uid)
    with store.engine.connect() as db:
        if db.scalar(select(events.c.day).where(cond, events.c.day == d)):
            if dep.message == "已启用，等待检查":
                persist(dep, row, False, "本交易日已有记录，等待下个交易日")
            return False
        if setup.run:
            from .local_live import find

            start = find(db, uid, setup.run).initial["d"]
        else:
            start = db.scalar(select(func.min(events.c.day)).where(cond))
    if d != end or any(
        max(b) != d or b[d]["flags"] or b[d]["c"] != a["last"][c]["c"]
        for c, b in data.items()
    ):
        raise ValueError("行情未齐、修订或事件待核")
    if not session(date.fromisoformat(d)):
        raise ValueError("请核对交易日历")
    nxt = following(d)
    rec = {
        "day": d,
        "next": nxt,
        "at": stamp,
        "versions": cfg.versions,
        "snapshot": cfg.snapshot,
        "config": dep.config,
    }
    why = risk(a, None, setup)
    if why:
        persist(dep, row, False, why, {**rec, "state": "blocked"}, True)
        return False
    if paper.late(stamp, nxt):
        persist(dep, row, False, "已过截止，不追单", {**rec, "state": "missed"})
        return False
    if start and sum(r["d"] >= start for r in a["series"][:-1]) % setup.frequency:
        persist(dep, row, False, "非调仓日，已估值", {**rec, "state": "hold"})
        return False
    logs = []
    if setup.source in ("python", "local"):
        with store.engine.connect() as db:
            if setup.source == "local":
                from .local_live import live_inputs

                plan, locked = live_inputs(db, uid, setup.run)
            else:
                job = studio.find(db, uid, setup.job)
                plan, locked = (
                    runner.Plan.model_validate(job.plan),
                    job.report["validation"],
                )
        if setup.run and plan.mode == "B":
            if submission is None:
                return False
            from .local_live import accept

            w = accept(submission, dep, row, plan, rec)
        else:
            p = ft.Panel(
                data, days, ft.rates(store.market(cfg.snapshot)) if cfg.snapshot else {}
            )
            try:
                w, logs = runner.live(plan, locked, p, a, check)
            except (ValueError, ArithmeticError, KeyError, OSError, RecursionError):
                persist(
                    dep,
                    row,
                    False,
                    "策略运行失败，已暂停。请检查输入、代码和资源限制。",
                    stop=True,
                )
                return False
        if w is not None:
            a["ledger"]["pending"] = (d, w)
            a["signals"].append(
                {
                    "d": d,
                    "at": accounts.now(),
                    "kind": setup.source,
                    "target": w,
                    "state": "pending",
                    **({"run": setup.run} if setup.run else {"job": job.id}),
                    "versions": cfg.versions,
                }
            )
    else:
        paper.simulate(
            a,
            paper.Action(revision=row.revision, op="rule"),
            prepared=(cfg, inputs),
        )
        w = a["ledger"]["pending"][1]
    rec.update(at=accounts.now(), target=w, logs=logs)
    why = risk(a, w, setup)
    if paper.late(rec["at"], nxt):
        return False
    if why:
        persist(dep, row, False, why, {**rec, "state": "blocked"}, True)
    elif w is None:
        persist(dep, row, False, "策略跳过", {**rec, "state": "skip"})
    elif setup.mode == "observe":
        persist(dep, row, False, "仅观察，未下单", {**rec, "state": "observed"})
    else:
        a["signals"][-1].update(locked=True, executeOn=nxt)
        persist(
            dep, row, True, "计划已锁定，等待下个交易日日线", {**rec, "state": "locked"}
        )
    return False


def sweep(only=None):
    if not _dispatch.acquire(blocking=False):
        if only is not None:
            raise HTTPException(409, "系统正在核对账户，请稍后刷新")
        return False
    try:
        return dispatch(only)
    finally:
        _dispatch.release()


def dispatch(only):
    with store.engine.connect() as db:
        q = select(deployments).where(deployments.c.active)
        if only:
            q = q.where(deployments.c.book == only)
        rows = list(db.execute(q))
    again = False
    for dep in rows:
        try:
            row = paper.find(dep.owner, dep.book)
        except HTTPException:
            continue
        try:
            again = bool(tick(dep, row)) or again
        except HTTPException as e:
            persist(
                dep,
                row,
                False,
                str(e.detail),
                stop=e.status_code in (403, 404, 422, 503),
            )
        except ValueError as e:
            persist(dep, row, False, str(e)[:180])
        except Exception:
            logger.exception("Daily ETF task failed")
            persist(dep, row, False, "任务失败，等待重试")
    return again


@router.post("/automation/{ident}/sync")
def sync(ident: int, request: Request):
    with store.engine.connect() as db:
        dep = current(db, request.state.user, ident)
        if not dep or not dep.active:
            raise HTTPException(404, "无运行中的计划")
    if sweep(ident):
        sweep(ident)
    return {"ok": True}
