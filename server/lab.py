"""User-scoped paper accounts and model-assisted research."""

from datetime import UTC, datetime
from threading import Lock

from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import insert, select, update

from . import advisor, paper, store
from .store import research_log as logs
from .store import simulations as sims

router = APIRouter(prefix="/api/lab")
# Prevent a double click from making duplicate paid calls. Optimistic versions
# also reject out-of-date writes across processes.
locks = [Lock() for _ in range(64)]


def user(request):
    return request.state.user


def require_snapshot(ident):
    m = store.market(ident)
    if not m:
        raise HTTPException(404, "快照不存在")
    return m


def latest(conn, ident):
    if (
        conn.scalar(
            select(store.snapshots.c.id).order_by(store.snapshots.c.id.desc()).limit(1)
        )
        != ident
    ):
        raise HTTPException(409, "个人模拟盘仅可按最新快照成交，请切到最新行情后重试")


def log_rows(owner):
    with store.engine.connect() as conn:
        return [
            dict(r.payload, id=r.id)
            for r in conn.execute(
                select(logs)
                .where(logs.c.owner == owner)
                .order_by(logs.c.id.desc())
                .limit(30)
            )
        ]


@router.get("/model")
def model_status(request: Request):
    state = advisor.status(request.state.model_scope)
    if not request.state.server_ai:
        state["serverModel"] = None
    return state


@router.post("/model")
def configure(cfg: advisor.Configuration, request: Request):
    if cfg.provider == "server" and not request.state.server_ai:
        raise HTTPException(403, "服务器未为该用户开放共享模型")
    try:
        advisor.configure(request.state.model_scope, cfg)
        return model_status(request)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e


@router.post("/test")
def test_connection(request: Request):
    try:
        conn = advisor.connection(request.state.model_scope)
        advisor.complete(conn, [{"role": "user", "content": "Only reply OK"}])
        return {"ok": True, "model": conn.label}
    except ValueError as e:
        raise HTTPException(422, str(e)) from e


@router.get("/log")
def research_log(request: Request):
    return log_rows(user(request))


@router.post("/evidence")
def evidence(q: advisor.Question):
    try:
        return advisor.research_data(require_snapshot(q.snapshot), q)
    except ValueError as e:
        raise HTTPException(422, str(e)[:150]) from e


@router.post("/question")
def ask(q: advisor.Question, request: Request):
    owner = user(request)
    market = require_snapshot(q.snapshot)
    try:
        conn = advisor.connection(request.state.model_scope)
        context = []
        last = q.follow
        if last is not None:
            records = {r["id"]: r for r in log_rows(owner)}
            for _ in range(3):
                previous = records.get(last)
                if (
                    not previous
                    or previous["snapshot"] != q.snapshot
                    or previous["model"] != conn.label
                ):
                    if not context:
                        raise HTTPException(
                            409, "请选择同一快照、同一模型下的研究记录或新建对话"
                        )
                    break
                context[:0] = [
                    {"role": "user", "content": previous["prompt"]},
                    {"role": "assistant", "content": previous["answer"][:3000]},
                ]
                last = previous.get("follow")
                if not last:
                    break
        result, facts = advisor.answer(conn, market, q, context)
    except ValueError as e:
        raise HTTPException(422, str(e)[:180]) from e
    record = dict(
        **q.model_dump(mode="json"),
        answer=result,
        evidence=facts,
        model=conn.label,
        created=datetime.now(UTC).isoformat(),
    )
    with store.engine.begin() as db:
        ident = db.execute(
            insert(logs).values(owner=owner, payload=record)
        ).inserted_primary_key[0]
    return dict(**record, id=ident)


@router.get("/accounts")
def accounts(request: Request):
    with store.engine.connect() as db:
        rows = db.execute(
            select(sims).where(sims.c.owner == user(request)).order_by(sims.c.id.desc())
        )
        return [
            {
                "id": r.id,
                "version": r.version,
                "config": r.payload["config"],
                "day": r.payload["day"],
                "snapshot": r.payload["snapshot"],
                "equity": paper.mark(r.payload)["equity"],
                "active": bool(r.payload["position"]),
                "model": r.payload["model"],
                "startDay": r.payload["startDay"],
                **paper.performance(r.payload),
            }
            for r in rows
        ]


@router.post("/accounts")
def create(cfg: paper.Setup, request: Request):
    owner = user(request)
    m = require_snapshot(cfg.snapshot)
    try:
        model = (
            advisor.connection(request.state.model_scope).label
            if cfg.kind == "model"
            else None
        )
        payload = paper.initialize(cfg, m, model)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    with store.engine.begin() as db:
        if cfg.kind == "paper":
            latest(db, cfg.snapshot)
        ident = db.execute(
            insert(sims).values(owner=owner, kind=cfg.kind, version=1, payload=payload)
        ).inserted_primary_key[0]
    return paper.view(payload, ident, 1)


def account(owner, ident):
    with store.engine.connect() as db:
        row = db.execute(
            select(sims).where(sims.c.owner == owner, sims.c.id == ident)
        ).first()
    if not row:
        raise HTTPException(404, "模拟账户不存在")
    return row


@router.get("/accounts/{ident}")
def read_account(ident: int, request: Request):
    row = account(user(request), ident)
    return paper.view(row.payload, row.id, row.version)


@router.delete("/accounts/{ident}")
def remove(ident: int, version: int, request: Request):
    owner = user(request)
    with locks[ident % len(locks)], store.engine.begin() as db:
        owned = (sims.c.owner == owner) & (sims.c.id == ident)
        if (
            db.execute(sims.delete().where(owned, sims.c.version == version)).rowcount
            != 1
        ):
            if db.scalar(select(sims.c.id).where(owned)):
                raise HTTPException(409, "账户已变更，请刷新")
            raise HTTPException(404, "模拟账户不存在")
    return {"ok": True}


@router.post("/accounts/{ident}")
def trade(ident: int, cmd: paper.Order, request: Request):
    owner = user(request)
    with locks[ident % len(locks)]:
        row = account(owner, ident)
        a = row.payload
        if row.version != cmd.version or a["snapshot"] != cmd.snapshot:
            raise HTTPException(409, "账户或行情已更新，重新读取后再试")
        try:
            if row.kind == "paper":
                paper.manual_order(a, cmd)
            else:

                def predict(features):
                    conn = advisor.connection(request.state.model_scope)
                    if a["model"] != conn.label:
                        raise ValueError("回放模型已改变，请切回原模型或新建回放")
                    return advisor.decide(conn, features)

                paper.step(a, require_snapshot(cmd.snapshot), cmd, predict)
        except ValueError as e:
            raise HTTPException(422, str(e)[:180]) from e
        with store.engine.begin() as db:
            if row.kind == "paper":
                latest(db, cmd.snapshot)
            saved = db.execute(
                update(sims)
                .where(
                    sims.c.id == ident,
                    sims.c.owner == owner,
                    sims.c.version == row.version,
                )
                .values(payload=a, version=row.version + 1)
            )
            if saved.rowcount != 1:
                raise HTTPException(409, "账户已更新，请重新读取")
        return paper.view(a, ident, row.version + 1)
