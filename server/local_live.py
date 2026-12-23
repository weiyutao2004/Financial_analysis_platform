"""Immutable local version bindings on the shared daily ETF scheduler."""

from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from sqlalchemy import JSON, Column, Integer, String, Table, func, select, update

from . import accounts, automation, store, studio
from . import etf_paper as paper
from . import local_strategy as local
from .analytics import Input

router = APIRouter(prefix=local.PREFIX)
runs = Table(
    "local_strategy_runs",
    store.schema,
    Column("id", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("version", String, index=True, nullable=False),
    Column("book", Integer, nullable=False),
    Column("created", String, nullable=False),
    Column("ended", String),
    Column("initial", JSON, nullable=False),
    Column("settings", JSON, nullable=False),
)
journal = Table(
    "local_strategy_journal",
    store.schema,
    Column("run", String, primary_key=True),
    Column("day", String, primary_key=True),
    Column("kind", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("payload", JSON, nullable=False),
)


def find(db, uid, ident):
    row = db.execute(
        select(runs).where(runs.c.owner == uid, runs.c.id == ident)
    ).first()
    if not row:
        raise HTTPException(404, "实测不存在")
    return row


def binding(db, uid, ident):
    r = find(db, uid, ident)
    dep = automation.current(db, uid, r.book)
    if r.ended or not dep or dep.config.get("run") != ident:
        raise HTTPException(409, "实测已结束")
    return r, dep


def live_inputs(db, uid, ident):
    r = find(db, uid, ident)
    v = local.owned(db, uid, r.version)
    if r.ended or not v.frozen:
        raise HTTPException(409, "版本未冻结或已停止")
    m = local.Manifest.model_validate(v.manifest)
    model = None if m.packet and v.spec and not v.spec["train"] else m.model
    return m, {"spec": v.spec, "model": model, "parameters": m.parameters}


def validate_local(db, uid, setup, a):
    m, _ = live_inputs(db, uid, setup.run)
    if set(a["config"]["versions"]) != set(m.versions) or str(m.end) > a["day"]:
        raise HTTPException(422, "账户日期或品种不匹配")
    return studio.require(
        db, uid, "local", setup.mode, *(["python"] if m.mode == "A" else [])
    )


def record(db, uid, ident, a, changed, event):
    """Append cloud marks and decisions in the same transaction as the ledger."""
    if event:
        db.execute(
            journal.insert().values(
                run=ident, owner=uid, day=event["day"], kind="decision", payload=event
            )
        )
    if changed:
        last = db.scalar(
            select(func.max(journal.c.day)).where(
                journal.c.run == ident, journal.c.owner == uid, journal.c.kind == "mark"
            )
        )
        if not last:
            last = find(db, uid, ident).initial["d"]
        entries = []
        for point in reversed(a["series"]):
            if point["d"] <= last:
                break
            fills = [o for o in a["ledger"]["orders"] if o["d"] == point["d"]]
            entries.append(
                {
                    "run": ident,
                    "owner": uid,
                    "day": point["d"],
                    "kind": "mark",
                    "payload": {**point, "orders": fills},
                }
            )
        if entries:
            db.execute(journal.insert(), entries)


class Start(Input):
    request_id: local.Key
    version: local.Key
    replace: local.Key | None = None
    book: int | None = Field(None, ge=1)
    action: Literal["observe", "auto"] = "observe"
    limit: float = Field(80, gt=0, le=100)
    reserve: float = Field(5, ge=0, le=100)
    drawdown: float = Field(10, gt=0, le=100)
    turnover: float = Field(200, gt=0, le=200)


def get_book(db, uid, book):
    row = db.execute(
        select(paper.books).where(paper.books.c.owner == uid, paper.books.c.id == book)
    ).first()
    if not row:
        raise HTTPException(404, "模拟账户不存在")
    return row


def bump(db, row):
    if (
        db.execute(
            update(paper.books)
            .where(
                paper.books.c.owner == row.owner,
                paper.books.c.id == row.id,
                paper.books.c.revision == row.revision,
            )
            .values(revision=row.revision + 1)
        ).rowcount
        != 1
    ):
        raise HTTPException(409, "账户已变更")


def slots(db, uid, cfg):
    dep = automation.deployments
    if (
        db.scalar(
            select(func.count())
            .select_from(dep)
            .where(dep.c.owner == uid, dep.c.active)
        )
        >= cfg.slots
    ):
        raise HTTPException(429, "部署已达上限")


@router.post("/runs")
def start(body: Start, request: Request):
    uid = request.state.user

    def write():
        if body.replace and not body.book:
            raise HTTPException(422, "请选择要切换的账户")
        v = local.owned(db, uid, body.version)
        if not v.frozen:
            raise HTTPException(409, "请先确认冻结版本")
        m = local.Manifest.model_validate(v.manifest)
        ident = local.identifier()
        cfg = automation.Setup(
            source="local",
            run=ident,
            mode=body.action,
            frequency=m.every,
            **body.model_dump(include={"limit", "reserve", "drawdown", "turnover"}),
        )
        if body.book:
            row = get_book(db, uid, body.book)
        else:
            if (
                db.scalar(
                    select(func.count())
                    .select_from(paper.books)
                    .where(paper.books.c.owner == uid)
                )
                >= 50
            ):
                raise HTTPException(429, "账户数量已达上限")
            try:
                a = paper.initialize(
                    paper.Open(
                        **m.costs.model_dump(),
                        capital=m.capital,
                        versions=m.versions,
                        benchmark=m.benchmark,
                        weights={m.symbol: 100},
                        rule="fixed",
                        mode="daily",
                        name=m.project[:32] + " V" + str(v.number),
                    )
                )
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
            book = db.execute(
                paper.books.insert().values(owner=uid, revision=1, payload=a)
            ).inserted_primary_key[0]
            row = get_book(db, uid, book)
        a = row.payload
        if a["config"]["mode"] != "daily" or a["ledger"]["pending"] or a["hold"]:
            raise HTTPException(409, "需要已就绪且无待成交订单的日线账户")
        dep = automation.current(db, uid, row.id)
        if body.replace:
            prior, current = binding(db, uid, body.replace)
            if (
                prior.book != row.id
                or current.active
                or not dep
                or dep.revision != current.revision
            ):
                raise HTTPException(409, "切换前请暂停该账户原实测")
            finish(db, prior)
        elif dep and (dep.active or dep.config.get("run")):
            raise HTTPException(409, "该账户已有计划")
        settings = {
            **cfg.model_dump(),
            "execution": a["config"],
            "modeName": m.mode,
            "digest": v.digest,
        }
        db.execute(
            runs.insert().values(
                owner=uid,
                id=ident,
                book=row.id,
                version=v.id,
                created=accounts.now(),
                settings=settings,
                initial=a["series"][-1],
            )
        )
        grants = validate_local(db, uid, cfg, a)
        slots(db, uid, grants)
        bump(db, row)
        t = automation.deployments
        values = {
            "active": True,
            "config": cfg.model_dump(),
            "message": "已启用，等待检查",
        }
        if dep:
            history = [*dep.history, {"at": accounts.now(), "config": dep.config}][-20:]
            if (
                db.execute(
                    update(t)
                    .where(
                        t.c.book == row.id,
                        t.c.owner == uid,
                        t.c.revision == dep.revision,
                    )
                    .values(**values, revision=dep.revision + 1, history=history)
                ).rowcount
                != 1
            ):
                raise HTTPException(409, "计划已变更")
        else:
            db.execute(
                t.insert().values(
                    book=row.id, owner=uid, revision=1, history=[], **values
                )
            )
        return {"id": ident, "book": row.id, "version": v.id}

    with studio.mutations, store.engine.begin() as db:
        studio.require(db, uid, "local")
        return local.receipt(db, uid, body, "start", write)


def summary(row, dep):
    attached = dep and dep.config.get("run") == row.id
    return {
        "id": row.id,
        "version": row.version,
        "book": row.book,
        "created": row.created,
        "ended": row.ended,
        "state": "stopped"
        if not attached
        else dep.config["mode"]
        if dep.active
        else "paused",
        "message": dep.message if attached else "",
    }


@router.get("/runs")
def listing(request: Request):
    uid = request.state.user
    with store.engine.connect() as db:
        dep = automation.deployments
        plans = {d.book: d for d in db.execute(select(dep).where(dep.c.owner == uid))}
        return [
            summary(r, plans.get(r.book))
            for r in db.execute(
                select(runs).where(runs.c.owner == uid).order_by(runs.c.created.desc())
            )
        ]


@router.get("/runs/{ident}")
def details(ident: str, request: Request):
    uid = request.state.user
    with store.engine.connect() as db:
        r = find(db, uid, ident)
        data = summary(r, automation.current(db, uid, r.book))
        entries = db.execute(
            select(journal)
            .where(journal.c.owner == uid, journal.c.run == ident)
            .order_by(journal.c.day)
        ).all()
        return {
            **data,
            "settings": r.settings,
            "series": [r.initial, *[x.payload for x in entries if x.kind == "mark"]],
            "decisions": [x.payload for x in entries if x.kind == "decision"],
        }


class Control(Input):
    request_id: local.Key
    action: Literal["observe", "auto", "pause", "stop"]


def finish(db, r):
    db.execute(
        update(runs)
        .where(runs.c.owner == r.owner, runs.c.id == r.id)
        .values(ended=accounts.now())
    )
    db.execute(
        local.tokens.delete().where(
            local.tokens.c.owner == r.owner, local.tokens.c.run == r.id
        )
    )


@router.post("/runs/{ident}/state")
def change(ident: str, body: Control, request: Request):
    uid = request.state.user

    def write():
        r, dep = binding(db, uid, ident)
        row = get_book(db, uid, r.book)
        mode = body.action
        active = mode in ("observe", "auto")
        cfg = automation.Setup.model_validate(dep.config)
        if active:
            cfg.mode = mode
            grants = validate_local(db, uid, cfg, row.payload)
            if not dep.active:
                slots(db, uid, grants)
        if mode == "stop":
            if row.payload["ledger"]["pending"]:
                raise HTTPException(409, "已有锁定交易，请结算后停止")
            finish(db, r)
        t = automation.deployments
        values = cfg.model_dump() if mode != "stop" else automation.Setup().model_dump()
        if (
            db.execute(
                update(t)
                .where(
                    t.c.owner == uid, t.c.book == r.book, t.c.revision == dep.revision
                )
                .values(
                    revision=dep.revision + 1,
                    active=active,
                    config=values,
                    message="已启用，等待检查"
                    if active
                    else "已停止"
                    if mode == "stop"
                    else "已暂停",
                )
            ).rowcount
            != 1
        ):
            raise HTTPException(409, "运行状态已更新")
        bump(db, row)
        return {"id": ident, "state": mode}

    with studio.mutations, store.engine.begin() as db:
        return local.receipt(db, uid, body, "state:" + ident, write)


def agent_access(db, uid, ident):
    r, dep = binding(db, uid, ident)
    if r.settings["modeName"] != "B":
        raise HTTPException(409, "仅本地执行模式可以创建 Agent")
    studio.require(db, uid, "local", dep.config["mode"])
    return r, dep


class Signal(Input):
    day: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    version: local.Key
    task_id: local.Hash
    code_sha256: local.Hash
    params_sha256: local.Hash
    model_sha256: local.Hash
    weights: dict | None


def challenge(r, dep, row, m, day, versions, snapshot):
    # A task is invalidated by any book mutation or plan change, including a pause.
    from .strategy_runner import digest

    return {
        "version": r.version,
        "day": day,
        "code_sha256": m.code_sha256,
        "model_sha256": m.model["sha256"],
        "params_sha256": digest(m.parameters),
        "task_id": digest(
            [
                r.id,
                r.settings["digest"],
                dep.revision,
                row.revision,
                day,
                versions,
                snapshot,
            ]
        ),
    }


def accept(submission, dep, row, m, rec):
    from .strategy_runner import digest, target

    r, body = submission
    expected = challenge(r, dep, row, m, rec["day"], rec["versions"], rec["snapshot"])
    if body.model_dump(exclude={"weights"}) != expected:
        raise HTTPException(409, "任务、日期、数据或策略指纹不匹配，请重新读取")
    try:
        w = target(body.weights, m.versions)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    rec.update(
        submission=digest(body.model_dump()), version=r.version, task=body.task_id
    )
    return w


@router.get("/runs/{ident}/task")
def task(ident: str, request: Request):
    from datetime import date, datetime

    from . import etf

    uid = request.state.user
    if getattr(request.state, "agent", None) != ident:
        raise HTTPException(403, "请使用绑定的 Agent 令牌")
    with store.engine.connect() as db:
        r, dep = agent_access(db, uid, ident)
        row = get_book(db, uid, r.book)
        a = row.payload
        d = a["day"]
        if (
            not dep.active
            or a["ledger"]["pending"]
            or db.scalar(
                select(automation.events.c.day).where(
                    automation.events.c.owner == uid,
                    automation.events.c.book == r.book,
                    automation.events.c.day == d,
                )
            )
        ):
            return None
        m, _ = live_inputs(db, uid, ident)
    now = accounts.now()
    stamp = datetime.fromisoformat(now).astimezone(paper.SH)
    nxt = automation.following(d)
    if (
        not automation.session(date.fromisoformat(d))
        or d > str(stamp.date())
        or (d == str(stamp.date()) and stamp.hour < 15)
        or paper.late(now, nxt)
        or sum(p["d"] >= r.initial["d"] for p in a["series"][:-1]) % m.every
    ):
        return None
    try:
        cfg = paper.fresh(paper.Open.model_validate(a["config"]))
        data, _, _ = etf.inputs(cfg)
    except ValueError as exc:
        raise HTTPException(409, "等待行情") from exc
    if any(
        max(b) != d or b[d]["flags"] or b[d]["c"] != a["last"][c]["c"]
        for c, b in data.items()
    ):
        return None
    return {
        **challenge(r, dep, row, m, d, cfg.versions, cfg.snapshot),
        "run": r.id,
        "next": nxt,
        "mode": dep.config["mode"],
        "versions": cfg.versions,
        "snapshot": cfg.snapshot,
        "portfolio": {k: a["ledger"][k] for k in ("nav", "positions", "cash")},
    }


@router.post("/runs/{ident}/signals")
def signal(ident: str, body: Signal, request: Request):
    from .strategy_runner import digest

    uid = request.state.user
    if getattr(request.state, "agent", None) != ident:
        raise HTTPException(403, "请使用对应的 Agent 令牌")

    def previous():
        with store.engine.connect() as db:
            old = db.scalar(
                select(journal.c.payload).where(
                    journal.c.owner == uid,
                    journal.c.run == ident,
                    journal.c.kind == "decision",
                    journal.c.day == body.day,
                )
            )
            if old and old.get("submission") != digest(body.model_dump()):
                raise HTTPException(409, "该日已有其他决策")
            return old

    # Serialize with the scheduler. The durable receipt is the decision itself.
    with automation._dispatch:
        with store.engine.connect() as db:
            r, dep = agent_access(db, uid, ident)
            row = get_book(db, uid, r.book)
        if old := previous():
            return old
        if (
            not dep.active
            or body.day != row.payload["day"]
            or body.version != r.version
        ):
            raise HTTPException(409, "版本或信号日不匹配，或实测已暂停")
        try:
            automation.tick(dep, row, submission=(r, body))
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        if result := previous():
            return result
        raise HTTPException(409, "没有可执行任务或已过截止时间")
