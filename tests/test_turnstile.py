"""No live credentials. Replace Siteverify while exercising real HTTP auth and storage."""

import secrets
from time import time

import httpx
import pyotp
from sqlalchemy import select
from test_workspaces import PWD

from server import accounts, security, store

pytest_plugins = ("test_workspaces",)
CONFIG = "/api/admin/security"


def settings(admin, **changes):
    cfg = admin.get(CONFIG).json()
    return {
        **{
            k: cfg[k]
            for k in ("enabled", "open", "revision", "actions", "site", "hosts")
        },
        "password": PWD,
        **changes,
    }


def verify(monkeypatch):
    calls = []

    def post(url, **kw):
        assert url == security.SITEVERIFY and not kw["follow_redirects"]
        data = kw["data"]
        calls.append(data)
        action = data["response"].split(".")[0]
        if action == "offline":
            raise httpx.ReadTimeout("offline")
        payload = {
            "action": action,
            "success": action != "bad",
            "hostname": "other.test" if action == "wrong" else "testserver",
        }
        return httpx.Response(200, json=payload, request=httpx.Request("POST", url))

    monkeypatch.setattr(security.httpx, "post", post)
    return calls


def token(action):
    return action + "." + secrets.token_hex(16)


def test_turnstile_storage_and_actions(site, monkeypatch):
    host, new = site
    ops, a = new("admin"), new("alice")
    calls = verify(monkeypatch)
    assert a.get(CONFIG).status_code == 403
    assert not host.get("/api/auth/config").json()["site"]
    assert calls == []
    secret = secrets.token_hex(18)
    cfg = settings(
        ops, enabled=True, site="test-site", hosts="testserver", secret=secret
    )
    assert ops.post(CONFIG + "/save", json=cfg).status_code == 403
    assert ops.post(
        CONFIG + "/test", json={**cfg, "proof": token("admin_test")}
    ).is_success
    assert not ops.get(CONFIG).json()["configured"]
    assert ops.post(
        CONFIG + "/save", json={**cfg, "proof": token("admin_test")}
    ).is_success
    assert ops.get(CONFIG).json()["configured"]
    assert secret not in ops.get(CONFIG).text + host.get("/api/auth/config").text
    with store.engine.connect() as db:
        assert secret.encode() not in db.scalar(select(security.config.c.encrypted))
    data = {"login": "test-user", "password": PWD}
    code = ops.post("/api/admin/invites", json={}).json()["code"]
    assert (
        host.post(
            "/api/login", json={**data, "code": code, "proof": token("login")}
        ).status_code
        == 403
    )
    for challenge, status in [
        (None, 403),
        (token("login"), 403),
        (token("offline"), 503),
    ]:
        assert (
            host.post("/api/register", json={**data, "proof": challenge}).status_code
            == status
        )
    proof = token("register")
    assert host.post("/api/register", json={**data, "proof": proof}).is_success
    assert host.post("/api/register", json={**data, "proof": proof}).status_code == 403
    assert calls[-1]["secret"] == secret
    for name in ["alice", "admin"]:
        login = {"login": name, "password": PWD}
        assert host.post("/api/login", json=login).status_code == 403
        assert host.post(
            "/api/login", json={**login, "proof": token("login")}
        ).is_success
    url = "/api/research-access/redeem"
    assert a.post(url, json={"code": code}).status_code == 403
    assert a.post(url, json={"code": code, "proof": token("redeem")}).is_success
    monkeypatch.setenv("TURNSTILE_ALLOWED_HOSTNAMES", "example.org")
    assert (
        host.post("/api/login", json={**data, "proof": token("login")}).status_code
        == 403
    )
    monkeypatch.setenv("TURNSTILE_ENABLED", "0")
    assert host.post("/api/login", json=data).is_success
    assert "enabled" in ops.get(CONFIG).json()["locked"]
    assert ops.post(CONFIG + "/save", json=settings(ops, open=False)).is_success
    assert host.post("/api/register", json=data).status_code == 403
    assert host.post("/api/login", json={**data, "code": code}).status_code == 403
    assert host.post("/api/login", json=data).is_success


def test_security_mfa_and_env(site, monkeypatch):
    host, _new = site
    secret = pyotp.random_base32()
    with store.engine.begin() as db:
        accounts.create(db, accounts.Login(login="ops2", password=PWD), "admin", secret)
    verify(monkeypatch)
    for name, value in {
        "TURNSTILE_SITE_KEY": "test-site",
        "TURNSTILE_SECRET_KEY": secrets.token_hex(12),
        "TURNSTILE_ENABLED": "1",
        "TURNSTILE_ALLOWED_HOSTNAMES": "testserver",
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(accounts, "PUBLIC", True)
    host.base_url = httpx.URL("https://testserver/")
    # An accepted challenge alone cannot replace the administrator's TOTP.
    data = {"login": "ops2", "password": PWD}
    assert (
        host.post("/api/login", json={**data, "proof": token("login")}).status_code
        == 401
    )
    instant = int(time())
    monkeypatch.setattr(accounts, "time", lambda: instant)
    otp = pyotp.TOTP(secret)
    r = host.post(
        "/api/login", json={**data, "otp": otp.at(instant), "proof": token("login")}
    )
    assert r.is_success
    host.headers["X-Workspace"] = r.json()["session"]
    body = settings(host, open=False)
    assert (
        host.post(
            CONFIG + "/save", json={**body, "proof": token("admin_test")}
        ).status_code
        == 403
    )
    monkeypatch.setattr(accounts, "time", lambda: instant + 30)
    assert host.post(
        CONFIG + "/save",
        json={**body, "proof": token("admin_test"), "otp": otp.at(instant + 30)},
    ).is_success
    assert not host.get("/api/auth/config").json()["open"]
    assert (
        host.get("/api/admin/security-events").json()[0]["event"] == "security-update"
    )


def test_rate_and_no_bypass(site, monkeypatch):
    host, _ = site
    monkeypatch.setenv("TURNSTILE_ENABLED", "1")
    assert host.get("/api/auth/config").status_code == 503
    data = {"login": "alice", "password": PWD}
    assert host.post("/api/login", json=data).status_code == 503
    monkeypatch.setenv("TURNSTILE_ENABLED", "0")
    for _ in range(9):
        assert (
            host.post("/api/login", json={**data, "password": "invalid"}).status_code
            == 401
        )
    assert host.post("/api/login", json=data).status_code == 429
