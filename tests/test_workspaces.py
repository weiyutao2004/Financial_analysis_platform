"""No external requests. Test real session cookies against a disposable database."""

from datetime import date, timedelta
from time import time

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from starlette.websockets import WebSocketDisconnect
from test_platform import bond

from server import accounts, admin, advisor, main, oanda, store

HEADERS = {"X-Bond-Desk": "1"}
PWD = "test-passphrase-01"


def sign(c, login, **params):
    resp = c.post("/api/login", json=dict(login=login, password=PWD, **params))
    assert resp.status_code == 200, resp.text
    assert "httponly" in resp.headers["set-cookie"].lower()
    c.headers["X-Workspace"] = resp.json()["session"]
    return resp.json()


@pytest.fixture
def site(tmp_path, monkeypatch):
    monkeypatch.setattr(
        store, "engine", create_engine("sqlite:///" + str(tmp_path / "session.db"))
    )
    monkeypatch.setattr(accounts, "bootstrap", None)
    monkeypatch.setattr(accounts, "PUBLIC", False)
    monkeypatch.setattr(advisor, "SESSIONS", {})
    monkeypatch.setenv("BOND_MASTER_KEY", Fernet.generate_key().decode())
    with TestClient(main.app, headers=HEADERS) as lifecycle:
        with store.engine.begin() as db:
            for name in ("alice", "bob", "admin"):
                accounts.create(
                    db,
                    accounts.Login(login=name, password=PWD),
                    "admin" if name == "admin" else "user",
                )
        days = [str(date(2025, 3, 1) + timedelta(i)) for i in range(90)]
        store.save_market(
            {
                "asof": days[-1],
                "onshore": {
                    "series": {"h10": dict.fromkeys(days, 7.1)},
                    "reports": {"h10": {"name": "FX", "count": 90}},
                },
            }
        )

        def client(name):
            c = TestClient(main.app, headers=HEADERS)
            sign(c, name)
            return c

        yield lifecycle, client


@pytest.fixture
def researchers(site):
    """Two distinct editor accounts, initially without compute or trading rights."""
    from sqlalchemy import select

    from server import studio

    with store.engine.begin() as db:
        for uid in db.scalars(
            select(accounts.users.c.uid).where(accounts.users.c.role == "user")
        ):
            studio.set_rights(db, uid, studio.Rights(research=True))
    return site


def test_roles_and_login(site):
    anon, client = site
    assert anon.get("/api/market").status_code == 401
    assert (
        anon.post(
            "/api/login", json={"login": "mfa", "password": PWD, "role": "admin"}
        ).status_code
        == 422
    )
    assert (
        anon.post(
            "/api/login",
            json={"login": "alice", "password": PWD},
            headers={"origin": "https://other.invalid"},
        ).status_code
        == 403
    )
    assert (
        anon.post(
            "/api/login", json={"login": "alice", "password": PWD, "code": "unused"}
        ).status_code
        == 401
    )
    a = client("alice")
    for path in ("admin/users", "admin/oanda"):
        assert a.get("/api/" + path).status_code == 403
    for path in ("admin/oanda", "admin/revision", "refresh"):
        assert a.post("/api/" + path, json={}).status_code == 403
    admin_client = client("admin")
    assert admin_client.get("/api/session/check").is_success
    profiles = admin_client.get("/api/admin/users").json()
    assert {x["login"] for x in profiles} == {"alice", "bob"}
    assert all(set(x) == {"login", "created", "seen"} for x in profiles)
    for path in (
        "book",
        "lab/model",
        "lab/log",
        "lab/accounts",
        "live/status",
        "live/accounts/1/equity",
    ):
        assert admin_client.get("/api/" + path).status_code == 403
    assert a.get("/api/book", headers={"X-Workspace": "old-tab"}).status_code == 401
    assert a.put(
        "/api/preferences",
        json={"language": "en", "watchlist": ["USD/CNY", "credit:AA:3"]},
    ).is_success
    assert client("bob").get("/api/session").json()["prefs"] == {}
    assert client("alice").get("/api/session").json()["prefs"]["watchlist"] == [
        "USD/CNY",
        "credit:AA:3",
    ]
    with store.engine.begin() as db:
        once = accounts.issue(db, 1, "admin")
    assert sign(anon, "new-user", code=once)["role"] == "user"
    assert (
        anon.post(
            "/api/login", json={"login": "second", "password": PWD, "code": once}
        ).status_code
        == 401
    )


def test_personal_data_and_session_keys(site, monkeypatch):
    _, client = site
    a, b = client("alice"), client("bob")
    payload = {"bonds": [bond(code="Private").model_dump(mode="json")], "version": 0}
    assert a.put("/api/book", json=payload).is_success
    assert b.get("/api/book").json()["bonds"] == []
    assert b.put("/api/book", json={"version": 1, "bonds": []}).status_code == 409
    assert a.get("/api/book").json()["bonds"][0]["code"] == "Private"
    token = "fixture-only-api-token"
    model = {"provider": "deepseek", "key": token, "model": "fixture"}
    r = a.post("/api/lab/model", json=model)
    assert r.is_success and token not in r.text
    assert token not in a.post("/api/lab/model", json={**model, "bad": token}).text
    other = client("alice")
    for c in (other, b):
        assert not c.get("/api/lab/model").json()["configured"]
    monkeypatch.setattr(advisor, "complete", lambda *args: "reply")
    result = a.post(
        "/api/lab/question",
        json={
            "prompt": "private",
            "topic": "market",
            "snapshot": 1,
            "origin": "CNY",
            "target": "USD",
        },
    )
    assert result.is_success, result.text
    assert b.get("/api/lab/log").json() == []
    assert other.get("/api/lab/log").json()[0]["prompt"] == "private"
    for kind in ("paper", "manual"):
        created = a.post(
            "/api/lab/accounts",
            json={
                "snapshot": 1,
                "kind": kind,
                "origin": "CNY",
                "target": "USD",
                "hold": 1,
                "rounds": 2,
            },
        )
        assert created.is_success, created.text
        path = "/api/lab/accounts/" + str(created.json()["id"])
        assert b.get(path).status_code == 404
        assert (
            b.post(
                path, json={"snapshot": 1, "version": 1, "action": "close"}
            ).status_code
            == 404
        )
    assert b.get("/api/lab/accounts").json() == []
    assert a.post("/api/logout", json={}).is_success
    assert not advisor.SESSIONS and a.get("/api/book").status_code == 401
    assert other.post(
        "/api/password", json={"current": PWD, "new": PWD + "x"}
    ).is_success
    assert other.get("/api/lab/accounts").status_code == 401


def test_shared_quotes_private_ledger_and_ws_revocation(site):
    host, client = site
    a, b = client("alice"), client("bob")
    feed = host.app.state.feed
    feed.discover({"EUR_USD": {"digits": 5, "pip": 0.0001}})
    root = "/api/live"

    def tick():
        feed.ingest(
            {
                "symbol": "EUR_USD",
                "bid": 1.1,
                "ask": 1.1001,
                "ts": time(),
                "time": accounts.now(),
                "active": True,
            }
        )

    tick()
    for i, c in enumerate([a, b], 1):
        assert c.post(root + "/accounts", json={"symbol": "EUR_USD"}).json()["id"] == i
        assert c.post(
            root + "/accounts/" + str(i),
            json={
                "version": 1,
                "requestId": "test-order",
                "action": "long" if i == 1 else "short",
                "lots": 0.1,
            },
        ).is_success
    tick()
    states = [c.get(root + "/status").json() for c in [a, b]]
    assert states[0]["pairs"] == states[1]["pairs"]
    assert [len(s["accounts"]) for s in states] == [1, 1]
    assert [s["accounts"][0]["positions"][0]["side"] for s in states] == [1, -1]
    assert (
        b.post(
            root + "/accounts/1",
            json={"requestId": "test-order", "action": "close", "version": 2},
        ).status_code
        == 404
    )
    for action in ("equity", "trades", "orders"):
        assert b.get(root + "/accounts/1/" + action).status_code == 404
    path = root + "/ws?workspace=" + a.headers["X-Workspace"]
    with a.websocket_connect(path, headers={"origin": "http://testserver"}) as ws:
        assert [r["id"] for r in ws.receive_json()["accounts"]] == [1]
        assert a.post("/api/logout", json={}).is_success
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_immutable_revisions_and_rollback(site):
    _, client = site
    c = client("admin")
    data = {
        "base": 1,
        "scope": "onshore",
        "code": "h10",
        "rows": "2025-03-03,7.2",
        "reason": "review",
    }
    path = "/api/admin/revision"
    assert c.post(path, json=data).json()["preview"][0]["before"] == 7.1
    assert store.market()["id"] == 1
    for rows in (
        "2025-03-03,nan",
        "2025-03-03,7.1",
        "2025-03-03,-1",
        "2025-03-03,7.2\n2025-03-03,7.3",
    ):
        assert c.post(path, json=dict(data, rows=rows, publish=True)).status_code == 422
    data["publish"] = True
    assert c.post(path, json=data).json()["id"] == 2
    assert c.post(path, json=data).status_code == 409
    assert c.post(path, json=dict(data, base=2, restore=1)).json()["id"] == 3
    assert [
        store.market(i)["onshore"]["series"]["h10"]["2025-03-03"] for i in (1, 2, 3)
    ] == [7.1, 7.2, 7.1]


def test_admin_feed_config_does_not_expose_secret(site, monkeypatch):
    _, client = site
    c = client("admin")

    async def check(cfg):
        if cfg.token == "bad":
            raise oanda.FeedError("unavailable")
        return True

    monkeypatch.setattr(admin, "check_feed", check)
    monkeypatch.setattr(main.Feed, "start", lambda _: None)
    config = {
        "token": "fixture-practice-token",
        "symbols": "EUR_USD",
        "account": "10-123",
        "apply": True,
    }
    path = "/api/admin/oanda"
    r = c.post(path, json=config)
    assert r.is_success and config["token"] not in r.text
    assert config["token"] not in c.get(path).text
    assert config["token"] not in oanda.CONFIG.read_text()
    assert c.post(path, json=dict(config, token="bad")).status_code == 422
    assert oanda.settings().token == config["token"]


def test_first_run_uses_new_workspace(site, monkeypatch):
    c, _ = site
    with store.engine.begin() as db:
        db.execute(accounts.users.delete())
    monkeypatch.setattr(accounts, "bootstrap", "fixture-only")
    assert store.save_book("local", 0, {"bonds": [bond().model_dump(mode="json")]})
    assert c.get("/api/book").status_code == 401
    assert c.get("/api/session").json() == {"setup": True}
    assert (
        c.post(
            "/api/login",
            json={
                "login": "founder",
                "password": PWD,
                "code": "fixture-only",
                "claim_local": True,
            },
        ).status_code
        == 422
    )
    assert sign(c, "founder", code="fixture-only")["role"] == "both"
    assert c.get("/api/book").json()["version"] == 0
    assert (
        c.post(
            "/api/login",
            json={"login": "second", "password": PWD, "code": "fixture-only"},
        ).status_code
        == 401
    )


def test_public_requires_mfa_and_secure_cookie(tmp_path, monkeypatch):
    import pyotp

    monkeypatch.setattr(
        store, "engine", create_engine("sqlite:///" + str(tmp_path / "public.db"))
    )
    monkeypatch.setattr(accounts, "PUBLIC", True)
    monkeypatch.setattr(accounts, "COOKIE", "__Host-hc")
    monkeypatch.setenv("BOND_MASTER_KEY", Fernet.generate_key().decode())
    store.schema.create_all(store.engine)
    with pytest.raises(RuntimeError):
        accounts.setup()
    otp = pyotp.random_base32()
    with store.engine.begin() as db:
        accounts.create(db, accounts.Login(login="admin", password=PWD), "admin", otp)
    with TestClient(main.app, base_url="https://example.org", headers=HEADERS) as c:
        assert c.get("/api/market", auth=("old", PWD)).status_code == 401
        assert (
            c.post("/api/login", json={"login": "admin", "password": PWD}).status_code
            == 401
        )
        code = pyotp.TOTP(otp).now()
        sign(c, "admin", otp=code)
        assert next(iter(c.cookies.jar)).secure
        assert c.get("/api/admin/users").status_code == 200
        assert (
            c.post(
                "/api/login", json={"login": "admin", "password": PWD, "otp": code}
            ).status_code
            == 401
        )
        assert (
            c.post("/api/logout", headers={"origin": "http://example.org"}).status_code
            == 403
        )
        assert c.post(
            "/api/logout", headers={"origin": "https://example.org"}
        ).is_success


def test_spot_results_across_users_and_revisions(site):
    import json

    from test_spot import TODAY, data, run

    _, client = site
    sample = data(income=5)
    sample["asof"] = TODAY.isoformat()
    sample["onshore"]["reports"] = {"boc": {"name": "bank", "count": 15}}
    sample["research"]["reports"] = {}
    old = store.save_market(sample)["id"]
    expected = json.loads(json.dumps(run(sample)))
    a, b, manager = (client(name) for name in ("alice", "bob", "admin"))
    params = {"source": "boc", "mode": "cash", "term": 1}
    path = "/api/spot?snapshot="
    assert a.put("/api/preferences", json={"language": "en", "days": 30}).is_success
    for c in (a, b):
        assert c.post(path + str(old), json=params).json() == expected
    change = {
        "scope": "funds",
        "code": "000198",
        "base": old,
        "rows": "2024-01-17,2.0",
        "reason": "verified",
        "publish": True,
    }
    new = manager.post("/api/admin/revision", json=change).json()["id"]
    for c in (a, b):
        assert c.post(path + str(old), json=params).json() == expected
        assert c.post(path + str(new), json=params).json()["rows"] != expected["rows"]


def test_expired_session_removes_personal_model(site):
    _, client = site
    a = client("alice")
    assert a.post(
        "/api/lab/model",
        json={"provider": "openai", "model": "demo", "key": "test-only"},
    ).is_success
    assert advisor.SESSIONS
    accounts.sessions[a.cookies[accounts.COOKIE]]["expires"] = 0
    assert a.get("/api/lab/log").status_code == 401
    assert not advisor.SESSIONS
    assert not client("alice").get("/api/lab/model").json()["configured"]


def test_shared_watch_preferences(site):
    _, login = site
    a, other, b = login("alice"), login("alice"), login("bob")

    def save(client, **values):
        return client.put("/api/preferences", json=values)

    keys = ["yield:cn:10", "etf:511090", "EUR/USD", "USD/CNH"]
    assert save(a, watchlist=keys, pinned=keys[1], focus=keys[-1]).is_success
    assert save(other, language="en", days=250).json()["watchlist"] == keys
    assert save(a, watchlist=keys[::-1]).json()["language"] == "en"
    assert save(other, watchlist=keys + keys).status_code == 422
    assert login("alice").get("/api/session").json()["prefs"]["watchlist"] == keys[::-1]
    assert save(a, watchlist=[]).json()["pinned"] == ""
    assert login("alice").get("/api/session").json()["prefs"]["watchlist"] == []
    assert b.get("/api/session").json()["prefs"] == {}


def test_platform_quote_age(site):
    from server import live

    _, login = site
    a, ops = login("alice"), login("admin")
    path = "/api/admin/quote-policy"
    assert a.get("/api/live/status").json()["quoteAge"] == 30
    assert a.put(path, json={"seconds": 10}).status_code == 403
    for n in [0, 121, 5.2, True]:
        assert ops.put(path, json={"seconds": n}).status_code == 422
    assert ops.put(path, json={"seconds": 17}).is_success
    assert a.get("/api/live/status").json()["quoteAge"] == 17
    assert a.get("/api/home/quotes").json()["quoteAge"] == 17
    assert ops.get("/api/admin/oanda").json()["quoteAge"] == 17
    assert live.Feed().quote_age == 17
