"""Server-enforced public enrolment and Turnstile. A single server owns the hot settings."""

import hashlib
import json
import os
import re
from collections import deque
from threading import Lock
from time import monotonic
from typing import Literal

import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, SecretStr
from sqlalchemy import Column, Integer, LargeBinary, Table, select

from . import accounts, store
from .analytics import Input

router = APIRouter(prefix="/api")
config = Table(
    "account_security",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("encrypted", LargeBinary, nullable=False),
)
SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
ENV = {
    "open": "BOND_REGISTRATION_OPEN",
    "enabled": "TURNSTILE_ENABLED",
    "site": "TURNSTILE_SITE_KEY",
    "secret": "TURNSTILE_SECRET_KEY",
    "hosts": "TURNSTILE_ALLOWED_HOSTNAMES",
}
DEFAULTS = {
    "open": True,
    "enabled": False,
    "site": "",
    "secret": "",
    "hosts": "",
    "actions": ["login", "register", "redeem"],
}
_bad_settings = "安全配置无效，请联系管理员"
mutex = Lock()
used = {}
buckets = {}


def rate(request, action, identity="", limit=20):
    # Only use the client address resolved by the trusted ASGI reverse proxy.
    peer = request.client.host if request.client else "unknown"
    now = monotonic()
    with mutex:
        for key in list(buckets):
            if buckets[key][-1] < now - 60:
                del buckets[key]
        for subject, cap in (
            (("ip:" + peer, limit), ("id:" + identity, 10))
            if identity
            else (("ip:" + peer, limit),)
        ):
            key = (store.engine, action, subject)
            if key not in buckets and len(buckets) >= 8192:
                raise HTTPException(429, "尝试过多，请稍后重试")
            q = buckets.setdefault(key, deque())
            while q and q[0] < now - 60:
                q.popleft()
            if len(q) >= cap:
                raise HTTPException(429, "尝试过多，请稍后重试")
            q.append(now)


def stored(db):
    blob = db.scalar(select(config.c.encrypted).where(config.c.id == 1))
    if blob is None:
        return dict(DEFAULTS)
    try:
        return {**DEFAULTS, **json.loads(accounts.vault().decrypt(blob))}
    except (InvalidToken, ValueError, TypeError) as exc:
        raise HTTPException(503, _bad_settings) from exc


def effective(current):
    result = dict(current)
    for key, name in ENV.items():
        if name in os.environ:
            value = os.environ[name].strip()
            if key in ("enabled", "open"):
                if value not in ("0", "1"):
                    raise HTTPException(503, _bad_settings)
                value = value == "1"
            result[key] = value
    return result


def read():
    with store.engine.connect() as db:
        return effective(stored(db))


def hosts(cfg):
    return {v.lower().strip() for v in cfg["hosts"].split(",") if v.strip()}


def valid(cfg, code=503):
    if cfg["enabled"] and (
        not cfg["actions"]
        or not cfg["secret"]
        or not re.fullmatch("[a-zA-Z0-9_-]{1,200}", cfg["site"])
        or not hosts(cfg)
        or any(not re.fullmatch("[a-z0-9.-]{1,253}", h) for h in hosts(cfg))
    ):
        raise HTTPException(code, "请检查 Turnstile 密钥、防护范围和允许的域名")


@router.get("/auth/config")
def public():
    cfg = read()
    valid(cfg)
    return {
        "open": cfg["open"],
        "site": cfg["site"] if cfg["enabled"] else "",
        "actions": cfg["actions"] if cfg["enabled"] else [],
    }


def challenge(cfg, action, proof):
    if not cfg["enabled"] or (action != "admin_test" and action not in cfg["actions"]):
        return
    valid(cfg)
    if not proof or not proof.get_secret_value():
        raise HTTPException(403, "请完成安全验证")
    token = proof.get_secret_value()
    digest = hashlib.sha256(token.encode()).digest()
    # Reserve locally too. Cloudflare duplicate detection may be eventually consistent.
    with mutex:
        now = monotonic()
        while used and next(iter(used.values())) < now - 310:
            del used[next(iter(used))]
        if digest in used:
            raise HTTPException(403, "安全验证已使用，请重新验证")
        if len(used) >= 32768:
            raise HTTPException(429, "尝试过多，请稍后重试")
        used[digest] = now
    try:
        response = httpx.post(
            SITEVERIFY,
            data={"secret": cfg["secret"], "response": token},
            timeout=6,
            follow_redirects=False,
        )
        response.raise_for_status()
        data = response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, "安全验证服务不可用，请稍后重试") from None
    if (
        not isinstance(data, dict)
        or data.get("success") is not True
        or data.get("action") != action
        or str(data.get("hostname", "")).lower() not in hosts(cfg)
    ):
        raise HTTPException(403, "安全验证失败或已过期，请重新验证")


def check(request, action, proof, uid=""):
    rate(request, action, uid, limit=10 if action == "register" else 40)
    cfg = read()
    if action == "register" and not cfg["open"]:
        raise HTTPException(403, "暂未开放注册")
    challenge(cfg, action, proof)
    return cfg


def unchanged(cfg):
    if read() != cfg:
        raise HTTPException(409, "安全配置已更新，请刷新")


class Settings(Input):
    open: bool
    enabled: bool
    actions: list[Literal["login", "register", "redeem"]] = Field(max_length=3)
    site: str = Field(max_length=200)
    hosts: str = Field(max_length=1200)
    secret: SecretStr = Field(default=SecretStr(""), max_length=512)
    proof: SecretStr | None = Field(None, max_length=2048)
    password: SecretStr | None = Field(None, max_length=160)
    otp: str = Field(default="", max_length=6)
    revision: str = Field(max_length=64)


def revision(db):
    return hashlib.sha256(
        db.scalar(select(config.c.encrypted).where(config.c.id == 1)) or b""
    ).hexdigest()


@router.get("/admin/security")
def settings():
    with store.engine.connect() as db:
        value = effective(stored(db))
        return {
            **{k: v for k, v in value.items() if k != "secret"},
            "configured": bool(value["secret"]),
            "locked": [k for k, v in ENV.items() if v in os.environ],
            "revision": revision(db),
        }


@router.post("/admin/security/{operation}")
def change(operation: Literal["test", "save"], body: Settings, request: Request):
    rate(request, "admin-security", request.state.user)
    with store.engine.connect() as db:
        current = stored(db)
    for key in DEFAULTS:
        if key in ENV and ENV[key] in os.environ:
            continue
        if key == "secret":
            if body.secret.get_secret_value().strip():
                current[key] = body.secret.get_secret_value().strip()
        else:
            current[key] = getattr(body, key)
    candidate = effective(current)
    valid(candidate, 422)
    if operation == "test" and not candidate["enabled"]:
        raise HTTPException(422, "请先启用防护")
    challenge(candidate, "admin_test", body.proof)
    if operation == "save":
        if not body.password:
            raise HTTPException(403, "请确认管理员密码")
        with accounts.auth_lock, store.engine.begin() as db:
            if body.revision != revision(db):
                raise HTTPException(409, "安全配置已更新，请刷新")
            actor = accounts.recheck(db, request, body)
            if actor.role not in ("admin", "both") or (
                accounts.PUBLIC and not actor.otp
            ):
                raise HTTPException(403, "仅管理员可操作")
            blob = accounts.vault().encrypt(json.dumps(current).encode())
            db.execute(config.delete())
            db.execute(config.insert().values(id=1, encrypted=blob))
            accounts.event(db, "security-update", actor.uid, "registration-turnstile")
    return {"ok": True}


@router.get("/admin/security-events")
def events():
    a = accounts.audit.c
    with store.engine.connect() as db:
        rows = (
            db.execute(
                select(a.stamp, a.event, a.target, a.actor, accounts.users.c.login)
                .outerjoin(accounts.users, accounts.users.c.uid == a.actor)
                .order_by(a.id.desc())
                .limit(100)
            )
            .mappings()
            .all()
        )
        # Resolve only current accounts. Do not expose internal IDs or retained hashes.
        users = {
            hashlib.sha256(uid.encode()).hexdigest(): login
            for uid, login in db.execute(
                select(accounts.users.c.uid, accounts.users.c.login)
            )
        }
        return [
            {
                "stamp": row.stamp,
                "event": row.event,
                "login": users.get(row.target) if row.actor == "self" else row.login,
                "member": users.get(row.target),
            }
            for row in rows
        ]
