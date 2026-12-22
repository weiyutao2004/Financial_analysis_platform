"""Login and account provisioning. A single process owns sessions and the live feed."""

import argparse
import getpass
import os
import secrets
import threading
from collections import deque
from datetime import UTC, datetime
from hashlib import sha256
from time import time
from typing import Literal

import pyotp
from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from cryptography.fernet import Fernet
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, SecretStr
from sqlalchemy import JSON, Column, Integer, String, Table, insert, select, update
from sqlalchemy.exc import IntegrityError

from . import advisor, store
from .analytics import Input

router = APIRouter(prefix="/api")
PUBLIC = os.getenv("BOND_PUBLIC") == "1"
COOKIE = "__Host-hc" if PUBLIC else "hc_session"
TTL = 8 * 3600
hasher = PasswordHasher()
dummy = hasher.hash(secrets.token_hex())
users = Table(
    "platform_users",
    store.schema,
    Column("uid", String, primary_key=True),
    Column("login", String, unique=True, nullable=False),
    Column("password", String, nullable=False),
    Column("role", String, nullable=False),
    Column("otp", String),
    Column("last_code", Integer),
    Column("created", String, nullable=False),
    Column("seen", String),
    Column("prefs", JSON, nullable=False),
)
sessions = {}
lock = threading.RLock()
auth_lock = threading.Lock()
attempts = deque()
invites = Table(
    "user_invites",
    store.schema,
    Column("code", String, primary_key=True),
    Column("expires", Integer, nullable=False),
)
receipts = Table(
    "invite_records",
    store.schema,
    Column("ident", String, primary_key=True),
    Column("digest", String, unique=True, nullable=False),
    Column("suffix", String),
    Column("issuer", String),
    Column("created", Integer),
    Column("expires", Integer, nullable=False),
    Column("used", Integer),
    Column("member", String),
    Column("revoked", Integer),
)
audit = Table(
    "account_events",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("event", String),
    Column("actor", String),
    Column("target", String),
    Column("stamp", Integer),
)
bootstrap = None


def vault():
    key = os.getenv("BOND_MASTER_KEY")
    if key:
        return Fernet(key.encode())
    if PUBLIC:
        raise RuntimeError("公网模式须设置 BOND_MASTER_KEY")
    path = store.root / "data" / "workspace.key"
    if not path.exists():
        with os.fdopen(
            os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
        ) as f:
            f.write(Fernet.generate_key())
    return Fernet(path.read_bytes())


def now():
    return datetime.now(UTC).isoformat()


def any_user():
    with store.engine.connect() as db:
        return db.scalar(select(users.c.uid).limit(1)) is not None


def claimed(owner):
    # A legacy owner can be attached to a login. Its old local credentials
    # must then stop working even if BOND_USERS was left configured.
    with store.engine.connect() as db:
        return db.scalar(select(users.c.uid).where(users.c.uid == owner)) is not None


def setup():
    global bootstrap
    if PUBLIC:
        cipher = vault()
        with store.engine.connect() as db:
            encrypted = db.scalars(
                select(users.c.otp).where(
                    users.c.role.in_(["admin", "both"]), users.c.otp.is_not(None)
                )
            ).all()
            for secret in encrypted:
                cipher.decrypt(secret.encode())
            if not encrypted:
                raise RuntimeError(
                    "请先用 python -m server.accounts create 管理员 --role admin --mfa 初始化管理员"
                )
    elif not any_user():
        bootstrap = secrets.token_urlsafe(12)
        print(f"首次登录请在浏览器设置账号。一次性初始化码  {bootstrap}", flush=True)


def verify(hash_, pwd):
    try:
        return hasher.verify(hash_, pwd)
    except VerificationError:
        return False


class Login(BaseModel, extra="forbid"):
    login: str = Field(pattern=r"^[a-zA-Z0-9_.\-\u4e00-\u9fff]{2,40}$")
    password: SecretStr = Field(min_length=1, max_length=160)
    otp: str = Field(default="", max_length=8)
    code: SecretStr | None = Field(default=None, max_length=100)
    claim_local: bool = False


def create(db, body, role="user", otp=None, claim=None):
    pwd = body.password.get_secret_value()
    if len(pwd) < 10 or not pwd.strip():
        raise HTTPException(422, "密码至少 10 个字符")
    if PUBLIC and role != "user" and not otp:
        raise HTTPException(422, "公网管理员须启用二次验证")
    # A legacy owner may be bound once, only via CLI or the initial local setup.
    uid = claim or "u:" + secrets.token_hex(16)
    db.execute(
        insert(users).values(
            uid=uid,
            login=body.login,
            password=hasher.hash(pwd),
            role=role,
            otp=vault().encrypt(otp.encode()).decode() if otp else None,
            created=now(),
            prefs={},
        )
    )
    return uid


def forget(key):
    account = sessions.pop(key, None)
    if account:
        advisor.SESSIONS.pop(account["scope"], None)


def cleanup():
    with lock:
        for k, item in list(sessions.items()):
            if item["expires"] <= time():
                forget(k)


def identify(req):
    with lock:
        key = req.cookies.get(COOKIE)
        item = sessions.get(key)
        if item and time() >= item["expires"]:
            forget(key)
            return None
        return item


def limit():
    with lock:
        while attempts and time() - attempts[0][0] > 60:
            attempts.popleft()
        if len(attempts) >= 30:
            raise HTTPException(429, "尝试过多，请稍后重试")
        ticket = (time(), secrets.token_hex(8))
        attempts.append(ticket)
        return ticket


def data(user):
    with store.engine.connect() as db:
        prefs = db.scalar(select(users.c.prefs).where(users.c.uid == user["uid"]))
        paused = db.scalar(
            select(store.pauses.c.deadline).where(store.pauses.c.owner == user["uid"])
        )
    return {
        "login": user["login"],
        "role": user["role"],
        "session": user["id"],
        "prefs": prefs or {},
        "paused": paused is not None,
    }


@router.get("/session/check")
def check():
    return {"ok": True}


@router.get("/session")
def session(request: Request):
    user = identify(request)
    return data(user) if user else {"setup": bool(bootstrap) and not any_user()}


@router.post("/login")
def login(body: Login, request: Request, response: Response):
    # Keep expensive password hashing off the session lock used by live sockets.
    ticket = limit()
    with auth_lock:
        return _login(body, request, response, ticket)


def _login(body, request, response, ticket):
    global bootstrap
    invalid = HTTPException(401, "登录信息或验证码有误")
    with store.engine.begin() as db:
        if body.code:
            code = body.code.get_secret_value()
            init = (
                not PUBLIC
                and bootstrap
                and secrets.compare_digest(bootstrap.encode(), code.encode())
                and not db.scalar(select(users.c.uid).limit(1))
            )
            if not init:
                digest = sha256(code.encode()).hexdigest()
                expiry = db.scalar(
                    select(invites.c.expires).where(invites.c.code == digest)
                )
                if (
                    expiry is None
                    or db.execute(
                        invites.delete().where(
                            invites.c.code == digest, invites.c.expires > time()
                        )
                    ).rowcount
                    != 1
                ):
                    raise invalid
            try:
                created_uid = create(
                    db,
                    body,
                    "both" if init else "user",
                    claim="local" if init and body.claim_local else None,
                )
            except IntegrityError:
                raise HTTPException(409, "账号已被使用") from None
            if init:
                bootstrap = None
            else:
                receipt(db, digest, expiry)
                db.execute(
                    update(receipts)
                    .where(receipts.c.digest == digest)
                    .values(used=int(time()), member=created_uid)
                )
        r = db.execute(select(users).where(users.c.login == body.login)).first()
        if (
            not verify(r.password if r else dummy, body.password.get_secret_value())
            or not r
        ):
            raise invalid
        if db.scalar(
            select(store.pauses.c.deadline).where(store.pauses.c.owner == r.uid)
        ):
            raise invalid
        fields = {"seen": now()}
        if r.otp:
            counter = int(time() // 30)
            totp = pyotp.TOTP(vault().decrypt(r.otp.encode()).decode())
            if (r.last_code or 0) >= counter or not totp.verify(body.otp):
                raise invalid
            fields["last_code"] = counter
        elif PUBLIC and r.role != "user":
            raise invalid
        db.execute(update(users).where(users.c.uid == r.uid).values(**fields))
    key = secrets.token_urlsafe(32)
    user = {
        "uid": r.uid,
        "role": r.role,
        "login": r.login,
        "id": secrets.token_urlsafe(16),
        "expires": time() + TTL,
        "scope": ("session", key),
    }
    with lock:
        forget(request.cookies.get(COOKIE))
        sessions[key] = user
        if ticket in attempts:
            attempts.remove(ticket)
    response.set_cookie(
        COOKIE,
        key,
        max_age=TTL,
        secure=PUBLIC,
        httponly=True,
        samesite="strict",
        path="/",
    )
    return data(user)


@router.post("/logout")
def logout(request: Request, response: Response):
    with lock:
        forget(request.cookies.get(COOKIE))
    response.delete_cookie(COOKIE, secure=PUBLIC, httponly=True, samesite="strict")
    return {"ok": True}


class Password(BaseModel, extra="forbid"):
    current: SecretStr = Field(min_length=1, max_length=160)
    new: SecretStr = Field(min_length=10, max_length=160)


@router.post("/password")
def change_password(body: Password, request: Request, response: Response):
    ticket = limit()
    with auth_lock:
        with store.engine.begin() as db:
            own = users.c.uid == request.state.user
            if not body.new.get_secret_value().strip() or not verify(
                db.scalar(select(users.c.password).where(own)),
                body.current.get_secret_value(),
            ):
                raise HTTPException(403, "密码不正确")
            db.execute(
                update(users)
                .where(own)
                .values(password=hasher.hash(body.new.get_secret_value()))
            )
        with lock:
            if ticket in attempts:
                attempts.remove(ticket)
            for key, v in list(sessions.items()):
                if v["uid"] == request.state.user:
                    forget(key)
    return logout(request, response)


class Preferences(Input):
    etfs: list[str] = Field(default_factory=list, max_length=200)
    etfPlan: str = Field("", max_length=8000)
    fxMode: Literal["blend", "history", "oanda"] = "blend"
    language: Literal["system", "zh", "en"] = "system"
    watch: list[str] | None = Field(None, max_length=160)
    cards: list[str] | None = Field(None, max_length=8)
    days: Literal[30, 90, 365, 0] = 90


@router.put("/preferences")
def save_preferences(body: Preferences, request: Request):
    if any(len(k) > 70 for k in (body.watch or []) + (body.cards or []) + body.etfs):
        raise HTTPException(422, "无效偏好")
    with store.engine.begin() as db:
        db.execute(
            update(users)
            .where(users.c.uid == request.state.user)
            .values(prefs=body.model_dump())
        )
    return body


@router.get("/admin/users")
def profiles():
    with store.engine.connect() as db:
        return (
            db.execute(
                select(users.c.login, users.c.created, users.c.seen)
                .where(users.c.role.in_(["user", "both"]))
                .order_by(users.c.login)
            )
            .mappings()
            .all()
        )


def receipt(db, digest, expiry, issuer=None, suffix=None):
    if not db.scalar(select(receipts.c.ident).where(receipts.c.digest == digest)):
        db.execute(
            insert(receipts).values(
                ident=secrets.token_hex(10),
                digest=digest,
                expires=expiry,
                created=int(time()) if issuer else None,
                issuer=issuer,
                suffix=suffix,
            )
        )


def issue(db, hours, issuer):
    token = secrets.token_urlsafe(24)
    digest = sha256(token.encode()).hexdigest()
    expiry = int(time()) + hours * 3600
    db.execute(insert(invites).values(code=digest, expires=expiry))
    receipt(db, digest, expiry, issuer, token[-4:])
    return token


class Invitation(Input):
    hours: int = Field(24, strict=True, ge=1, le=720)


@router.post("/admin/invites")
def issue_invite(body: Invitation, request: Request):
    issuer = identify(request)
    if not issuer:
        raise HTTPException(401, "请登录")
    with store.engine.begin() as db:
        return {"code": issue(db, body.hours, issuer["login"])}


@router.get("/admin/invites")
def list_invites():
    with auth_lock, store.engine.begin() as db:
        for row in db.execute(
            select(invites).where(invites.c.code.not_in(select(receipts.c.digest)))
        ).all():
            receipt(db, row.code, row.expires)
        rows = db.execute(
            select(receipts, users.c.login)
            .outerjoin(users, receipts.c.member == users.c.uid)
            .order_by(receipts.c.created.desc().nullslast(), receipts.c.ident)
        ).all()
        return [
            {
                "id": r.ident,
                "suffix": r.suffix,
                "issuer": r.issuer,
                "created": r.created,
                "expires": r.expires,
                "used": r.used,
                "login": r.login,
                "revoked": r.revoked,
                "status": "used"
                if r.used
                else "revoked"
                if r.revoked
                else "expired"
                if r.expires <= time()
                else "active",
            }
            for r in rows
        ]


@router.post("/admin/invites/{ident}/revoke")
def revoke(ident: str):
    with auth_lock, store.engine.begin() as db:
        selected = receipts.c.ident == ident
        digest = db.scalar(select(receipts.c.digest).where(selected))
        if (
            not digest
            or not db.execute(
                invites.delete().where(
                    invites.c.code == digest, invites.c.expires > time()
                )
            ).rowcount
        ):
            raise HTTPException(409, "该邀请码已失效")
        db.execute(update(receipts).where(selected).values(revoked=int(time())))
    return {"ok": True}


@router.get("/admin/members")
def members():
    with store.engine.connect() as db:
        return (
            db.execute(
                select(
                    users.c.login,
                    users.c.created,
                    users.c.seen,
                    store.pauses.c.deadline,
                )
                .outerjoin(store.pauses, users.c.uid == store.pauses.c.owner)
                .where(users.c.role == "user")
                .order_by(users.c.login)
            )
            .mappings()
            .all()
        )


class Confirm(BaseModel, extra="forbid"):
    login: str = Field(min_length=2, max_length=40)
    created: str | None = None
    password: SecretStr = Field(min_length=1, max_length=160)
    otp: str = Field(default="", max_length=6)
    restore: bool = False


def recheck(db, request, body):
    if not identify(request):
        raise HTTPException(401, "请登录")
    actor = db.execute(select(users).where(users.c.uid == request.state.user)).one()
    ticket = limit()
    error = HTTPException(403, "密码或动态验证码不正确")
    if not verify(actor.password, body.password.get_secret_value()):
        raise error
    if actor.otp:
        counter = int(time() // 30)
        if (actor.last_code or 0) >= counter or not pyotp.TOTP(
            vault().decrypt(actor.otp.encode()).decode()
        ).verify(body.otp):
            raise error
        db.execute(
            update(users).where(users.c.uid == actor.uid).values(last_code=counter)
        )
    with lock:
        if ticket in attempts:
            attempts.remove(ticket)
    return actor


# The service is single-process. Do not race an in-flight private write (e.g. model reply).
writing = {}


def event(db, name, actor, target):
    db.execute(
        insert(audit).values(
            event=name,
            actor=actor if actor != target else "self",
            target=sha256(target.encode()).hexdigest(),
            stamp=int(time()),
        )
    )


def lifecycle(body, request, personal):
    feed = request.app.state.feed
    pauses = store.pauses
    with auth_lock:
        with store.engine.begin() as db:
            actor = recheck(db, request, body)
            r = db.execute(
                select(users).where(users.c.login == body.login, users.c.role == "user")
            ).first()
            if (
                not r
                or (personal and (r.uid != actor.uid or body.restore))
                or (not personal and (actor.uid == r.uid or body.created != r.created))
            ):
                raise HTTPException(403, "只能操作指定的普通账户")
            uid = r.uid
            own = pauses.c.owner == uid
            deadline = db.scalar(select(pauses.c.deadline).where(own))
            if body.restore and (not deadline or deadline <= time()):
                raise HTTPException(409, "不在恢复期内")
            if not body.restore and deadline:
                raise HTTPException(409, "已在注销中")
        with feed.lock:
            with lock:
                if writing.get(uid):
                    raise HTTPException(409, "账户正在处理请求，请稍后重试")
                for key, s in list(sessions.items()):
                    if s["uid"] == uid:
                        forget(key)
            with store.engine.begin() as db:
                if body.restore:
                    db.execute(update(pauses).where(own).values(deadline=0))
                    event(db, "restore", actor.uid, uid)
                else:
                    db.execute(pauses.delete().where(own))
                    db.execute(
                        insert(pauses).values(
                            owner=uid, deadline=int(time()) + 7 * 86400
                        )
                    )
                    from . import studio

                    studio.suspend(db, uid)
                    event(db, "close", actor.uid, uid)
            feed.ledger.freeze(uid)
    return {"ok": True}


@router.post("/admin/members")
def manage_user(body: Confirm, request: Request):
    return lifecycle(body, request, False)


@router.post("/close-account")
def close_account(body: Confirm, request: Request, response: Response):
    lifecycle(body, request, True)
    return logout(request, response)


@router.post("/resume")
def resume(request: Request):
    uid = request.state.user
    feed = request.app.state.feed
    with auth_lock, feed.lock:
        if not identify(request):
            raise HTTPException(401, "请登录")
        with store.engine.begin() as db:
            if not db.execute(
                store.pauses.delete().where(
                    store.pauses.c.owner == uid, store.pauses.c.deadline == 0
                )
            ).rowcount:
                raise HTTPException(409, "账户状态已变化")
            event(db, "resume", uid, uid)
        feed.ledger.frozen.discard(uid)
    return {"ok": True}


def purge(feed):
    from . import arena, automation, etf_paper, intraday, research_api, studio, training

    p = store.pauses
    with auth_lock, feed.lock, store.engine.begin() as db:
        due = db.scalars(
            select(p.c.owner).where(p.c.deadline > 0, p.c.deadline <= time())
        ).all()
        for uid in due:
            ledgers = intraday.books
            owned = select(ledgers.c.id).where(ledgers.c.owner == uid)
            for table in (intraday.deals, intraday.equity_minutes):
                db.execute(table.delete().where(table.c.book.in_(owned)))
            for table in (
                ledgers,
                studio.grants,
                studio.drafts,
                studio.versions,
                automation.deployments,
                automation.events,
                etf_paper.books,
                research_api.jobs,
                research_api.tokens,
                store.simulations,
                store.research_log,
                training.games,
                arena.matches,
            ):
                db.execute(table.delete().where(table.c.owner == uid))
            db.execute(store.books.delete().where(store.books.c.name == uid))
            db.execute(
                update(receipts).where(receipts.c.member == uid).values(member=None)
            )
            db.execute(users.delete().where(users.c.uid == uid, users.c.role == "user"))
            db.execute(p.delete().where(p.c.owner == uid))
            event(db, "purge", uid, uid)
    for uid in due:
        with feed.lock:
            feed.ledger.drop(uid)


def main():
    parser = argparse.ArgumentParser(description="Manage platform logins on the server")
    parser.add_argument("action", choices=["create", "invite", "key", "reset"])
    parser.add_argument("login", nargs="?")
    parser.add_argument("--role", choices=["admin", "user", "both"], default="user")
    parser.add_argument("--mfa", action="store_true")
    parser.add_argument(
        "--claim", help="Explicitly bind one legacy ledger owner, e.g. local"
    )
    args = parser.parse_args()
    if args.action == "key":
        print(Fernet.generate_key().decode())
        return
    store.schema.create_all(store.engine)
    if args.action == "invite":
        with store.engine.begin() as db:
            code = issue(db, 24, "CLI")
        print("普通用户邀请码（单次有效，24 小时内使用）", code)
        return
    if not args.login:
        parser.error("需要用户名")
    if args.claim and (args.role == "admin" or args.claim.startswith("u:")):
        parser.error("仅可绑定旧个人工作区")
    password = getpass.getpass("新密码（至少 10 个字符） ")
    if (
        password != getpass.getpass("确认密码 ")
        or not 10 <= len(password) <= 160
        or not password.strip()
    ):
        parser.error("密码无效或不一致")
    otp = None
    if args.mfa or (PUBLIC and args.role != "user"):
        otp = pyotp.random_base32()
        print("请在验证器添加此 TOTP 密钥并妥善保管", otp)
        if not pyotp.TOTP(otp).verify(getpass.getpass("动态验证码 ")):
            parser.error("验证码错误")
    with store.engine.begin() as db:
        if args.action == "create":
            try:
                create(
                    db,
                    Login(login=args.login, password=password),
                    args.role,
                    otp,
                    args.claim,
                )
            except IntegrityError:
                parser.error("账号或旧账本已绑定")
        else:
            fields = {"password": hasher.hash(password)}
            if otp:
                fields.update(
                    otp=vault().encrypt(otp.encode()).decode(), last_code=None
                )
            if not db.execute(
                update(users).where(users.c.login == args.login).values(**fields)
            ).rowcount:
                parser.error("账号不存在")
            print("请重启服务以清除所有旧会话。")


if __name__ == "__main__":
    main()
