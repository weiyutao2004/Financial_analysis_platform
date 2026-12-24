"""Personal requests and one-time research grants. No role changes."""

import secrets
from time import time

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, SecretStr
from sqlalchemy import Column, Integer, String, Table, select, update

from . import accounts, security, store, studio
from .analytics import Input

router = APIRouter(prefix="/api")
applications = Table(
    "research_applications",
    store.schema,
    Column("owner", String, primary_key=True),
    Column("id", String, nullable=False, unique=True),
    Column("reason", String, nullable=False),
    Column("status", String, nullable=False),
    Column("created", Integer, nullable=False),
    Column("reviewed", Integer),
)
origins = Table(
    "registration_sources",
    store.schema,
    Column("owner", String, primary_key=True),
    Column("method", String, nullable=False),
)


def full():
    return studio.Rights(
        research=True, python=True, local=True, observe=True, auto=True
    )


def finish(db, uid, status):
    db.execute(
        update(applications)
        .where(applications.c.owner == uid, applications.c.status == "pending")
        .values(status=status, reviewed=int(time()))
    )


def enable(db, uid, actor, source):
    old = studio.rights(db, uid)
    if (
        source == "redeem"
        and all((old.research, old.python, old.local, old.observe, old.auto))
        and not old.expires
    ):
        raise HTTPException(409, "已开通完整研究权限")
    studio.set_rights(db, uid, full())
    finish(db, uid, "approved")
    accounts.event(db, "research-" + source, actor, uid)


def record(db, uid, invited):
    db.execute(
        origins.insert().values(owner=uid, method="invite" if invited else "public")
    )
    if invited:
        enable(db, uid, uid, "register")


class Redeem(Input):
    proof: SecretStr | None = Field(None, max_length=2048)
    code: SecretStr = Field(min_length=1, max_length=100)


def member(db, uid):
    if not db.scalar(
        select(accounts.users.c.uid).where(
            accounts.users.c.uid == uid,
            accounts.users.c.role == "user",
            accounts.users.c.uid.not_in(select(store.pauses.c.owner)),
        )
    ):
        raise HTTPException(403, "仅限有效普通账户")


@router.post("/research-access/redeem")
def redeem(body: Redeem, request: Request):
    uid = request.state.user
    cfg = security.check(request, "redeem", body.proof, uid)
    with accounts.auth_lock, studio.mutations, store.engine.begin() as db:
        security.unchanged(cfg)
        member(db, uid)
        accounts.consume(db, body.code.get_secret_value(), uid, "redeem")
        enable(db, uid, uid, "redeem")
    return {"ok": True}


@router.post("/admin/invites/{ident}/upgrade")
def upgrade(ident: str, request: Request):
    with accounts.auth_lock, store.engine.begin() as db:
        if not db.scalar(
            select(accounts.receipts.c.ident).where(
                accounts.receipts.c.ident == ident, accounts.available()
            )
        ) or db.scalar(
            select(accounts.benefits.c.ident).where(accounts.benefits.c.ident == ident)
        ):
            raise HTTPException(409, "仅能确认有效旧邀请码")
        db.execute(accounts.benefits.insert().values(ident=ident))
        accounts.event(db, "invite-upgrade", request.state.user, ident)
    return {"ok": True}


class Apply(Input):
    reason: str = Field(default="", max_length=300)


def status(db, uid):
    row = (
        db.execute(
            select(
                applications.c.status, applications.c.created, applications.c.reviewed
            ).where(applications.c.owner == uid)
        )
        .mappings()
        .first()
    )
    return dict(row) if row else None


@router.post("/research-access/apply")
def apply(body: Apply, request: Request):
    uid = request.state.user
    security.rate(request, "apply", uid)
    with studio.mutations, store.engine.begin() as db:
        member(db, uid)
        if studio.effective(db, uid).research:
            raise HTTPException(409, "已开通策略研究")
        previous = status(db, uid)
        if previous:
            if previous["status"] == "pending":
                return previous
            if previous["status"] == "denied" and previous["reviewed"] > time() - 86400:
                raise HTTPException(429, "申请未通过，请在审核后 24 小时再试")
            db.execute(applications.delete().where(applications.c.owner == uid))
        db.execute(
            applications.insert().values(
                owner=uid,
                id=secrets.token_hex(16),
                reason=body.reason,
                status="pending",
                created=int(time()),
            )
        )
        accounts.event(db, "research-apply", uid, uid)
        return status(db, uid)


@router.get("/admin/research-requests")
def pending():
    a = applications.c
    with store.engine.connect() as db:
        return (
            db.execute(
                select(a.id, accounts.users.c.login, a.reason, a.created)
                .join(accounts.users, a.owner == accounts.users.c.uid)
                .where(
                    a.status == "pending", a.owner.not_in(select(store.pauses.c.owner))
                )
                .order_by(a.created)
            )
            .mappings()
            .all()
        )


class Review(Input):
    approve: bool = Field(strict=True)


@router.post("/admin/research-requests/{ident}")
def review(ident: str, body: Review, request: Request):
    with studio.mutations, store.engine.begin() as db:
        uid = db.scalar(
            select(applications.c.owner).where(
                applications.c.id == ident, applications.c.status == "pending"
            )
        )
        if not uid:
            raise HTTPException(409, "申请已处理，请刷新")
        member(db, uid)
        if body.approve:
            enable(db, uid, request.state.user, "approve")
        else:
            finish(db, uid, "denied")
            accounts.event(db, "research-deny", request.state.user, uid)
    return {"ok": True}
