"""Release exercises. Only synthetic quotes and disposable databases."""

import json
import secrets
from copy import deepcopy
from datetime import UTC, datetime
from hashlib import sha256
from time import time

import pytest
from sqlalchemy import select, update
from test_workspaces import PWD, sign

from server import (
    accounts,
    advisor,
    intraday,
    live,
    paper,
    portfolio,
    store,
    training,
)

pytest_plugins = ("test_workspaces",)


def test_invite_lifecycle(site):
    c, new = site
    ops = new("admin")
    base = "/api/admin/invites"
    alice = new("alice")
    for method in ("get", "post"):
        assert getattr(alice, method)(base).status_code == 403
    with store.engine.begin() as db:
        valid = accounts.issue(db, 1, "admin")
        expired = accounts.issue(db, -1, "admin")
    assert {r["status"] for r in ops.get(base).json()} == {"active", "expired"}
    assert ops.post(base, json={"hours": 0}).status_code == 422
    code = ops.post(base, json={"hours": 72}).json()["code"]
    rows = ops.get(base)
    assert code not in rows.text and sha256(code.encode()).hexdigest() not in rows.text
    r = next(r for r in rows.json() if r["suffix"] == code[-4:])
    assert r["issuer"] == "admin" and abs(r["expires"] - r["created"] - 72 * 3600) <= 1
    path = base + "/" + r["id"] + "/revoke"
    assert alice.post(path).status_code == 403
    assert ops.post(path).is_success and ops.post(path).status_code == 409
    for denied in (code, expired):
        assert (
            c.post(
                "/api/login", json={"login": "member", "password": PWD, "code": denied}
            ).status_code
            == 401
        )
    assert (
        c.post(
            "/api/login", json={"login": "alice", "password": PWD, "code": valid}
        ).status_code
        == 409
    )
    assert sign(c, "member", code=valid)["role"] == "user"
    row = next(r for r in ops.get(base).json() if r["status"] == "used")
    assert row["login"] == "member" and row["used"]
    assert ops.post(base + "/" + row["id"] + "/revoke").status_code == 409


def prices(feed, monkeypatch):
    feed.discover(
        {
            s: {"digits": 5, "pip": 0.0001}
            for s in ["EUR_USD", "USD_JPY", "EUR_GBP", "GBP_USD", "AUD_CAD"]
        }
    )
    t = [float(int(time()))]
    monkeypatch.setattr(live, "time", lambda: t[0])

    def tick(symbol, bid, ask, elapsed=0.1):
        t[0] += elapsed
        feed.ingest(
            {
                "ts": t[0],
                "time": datetime.fromtimestamp(t[0], UTC).isoformat(
                    timespec="microseconds"
                ),
                "symbol": symbol,
                "bid": bid,
                "ask": ask,
                "active": True,
            },
            t[0],
        )

    tick("EUR_USD", 1.0998, 1.1)
    tick("USD_JPY", 150, 150.02)
    tick("EUR_GBP", 0.8500, 0.8502)
    tick("GBP_USD", 1.25, 1.2504)
    tick("AUD_CAD", 0.9, 0.9001)
    return tick


def book(c, **cfg):
    res = c.post("/api/live/accounts", json={"currency": "USD", "leverage": 10, **cfg})
    assert res.is_success, res.text
    return res.json()["id"]


def state(c):
    return c.get("/api/live/status").json()["accounts"][0]


def order(c, action, symbol, version=1, expected=200, ident=1, **kw):
    data = {
        "requestId": state(c)["order"]["requestId"]
        if action == "cancel"
        else secrets.token_hex(8),
        "symbol": symbol,
        "action": action,
        "version": version,
        "lots": 0.10,
        **kw,
    }
    res = c.post("/api/live/accounts/" + str(ident), json=data)
    assert res.status_code == expected, res.text


def test_shared_equity_hedge_partials_and_restart(site, monkeypatch):
    host, new = site
    f = host.app.state.feed
    a, b = new("alice"), new("bob")
    tick = prices(f, monkeypatch)
    book(a, initial=10000)
    order(a, "long", "EUR_USD", lots=0.1)
    tick("EUR_USD", 1.0998, 1.1)
    order(a, "short", "USD_JPY", 2, lots=0.1)
    tick("USD_JPY", 150, 150.02)
    tick("EUR_USD", 1.112, 1.1122)
    tick("USD_JPY", 150.88, 150.90)
    s = state(a)
    # 10k EUR x .012 USD = 120. 10k USD x -.9 JPY = -9000 JPY.
    # Cover JPY liability by selling USD at the current bid.
    assert s["margin"] == 1100 + 1000
    assert [p["allocation"] for p in s["positions"]] == [11, 10]
    assert s["positions"][1]["conversion"] == pytest.approx(1 / 150.88)
    assert s["equity"] == 10120 - round(9000 / 150.88, 2)
    assert s["free"] == s["equity"] - 2100
    assert s["ratio"] == pytest.approx(s["equity"] / 21)
    order(b, "close", "USD_JPY", 3, 404, ticket=2)
    order(a, "short", "EUR_USD", 3, lots=0.05)
    tick("EUR_USD", 1.112, 1.1122)
    assert len(state(a)["positions"]) == 3
    order(a, "close", "EUR_USD", 4, 409)
    order(a, "close", "EUR_USD", 4, ticket=1, lots=0.05)
    tick("EUR_USD", 1.112, 1.1122)
    s = state(a)
    assert s["balance"] == 10060 and s["margin"] == 550 + 1000 + 556
    assert s["positions"][0]["units"] == 5000
    assert s["positions"][2]["side"] == -1
    assert s["equity"] == 10119 - round(9000 / 150.88, 2)
    f.ledger = intraday.Ledger()
    assert state(a)["equity"] == s["equity"]
    assert state(a)["positions"] == s["positions"]
    assert not b.get("/api/live/status").json()["accounts"]
    assert a.get("/api/live/accounts/1/trades").json()[0]["symbol"] == "EUR_USD"


def test_cross_rates_missing_routes_and_stale_legs(site, monkeypatch):
    host, new = site
    a = new("alice")
    tick = prices(host.app.state.feed, monkeypatch)
    book(a, leverage=10, initial=2000)
    order(a, "long", "AUD_CAD", expected=409)
    order(a, "long", "EUR_GBP", expected=422, terms={"leverage": 12})
    order(a, "long", "EUR_GBP", lots=0.1)
    tick("EUR_GBP", 0.8500, 0.8502)
    s = state(a)
    assert s["margin"] == round(10000 * 0.8502 * 1.2504 / 10, 2)
    assert s["floatPnl"] == -2.50
    tick("EUR_GBP", 0.8602, 0.8604)
    assert state(a)["floatPnl"] == 125
    tick("GBP_USD", 1.26, 1.2605)
    assert state(a)["floatPnl"] == 126
    order(a, "short", "EUR_USD", 2, lots=0.2)
    tick("EUR_USD", 1.1, 1.1002)
    assert len(state(a)["positions"]) == 1 and "保证金" in state(a)["message"]
    tick("EUR_GBP", 0.86, 0.8602, 31)
    assert state(a)["stale"]
    tick("USD_JPY", 151, 151.1)
    order(a, "long", "USD_JPY", 2, 409, lots=0.01)
    tick("EUR_USD", 1.1, 1.1002)
    # An alternative GBP -> EUR -> USD route restores the mark.
    assert state(a)["floatPnl"] == round(98 / 0.8602 * 1.1, 2)
    tick("GBP_USD", 1.26, 1.2605)
    assert not state(a)["stale"]
    order(a, "short", "EUR_USD", 2, lots=0.01)
    order(a, "cancel", "EUR_USD", 2)
    tick("EUR_USD", 1.1, 1.1002)
    assert len(state(a)["positions"]) == 1


def test_cross_through_two_legs_and_both_sides():
    quotes = {
        "EUR_USD": {"active": True, "bid": 1.2, "ask": 1.21},
        "USD_JPY": {"active": True, "bid": 150, "ask": 151},
    }
    assert portfolio.rate(quotes, "JPY", "EUR") == pytest.approx(1 / 151 / 1.21)
    assert portfolio.rate(quotes, "JPY", "EUR", True) == pytest.approx(1 / 150 / 1.2)
    assert portfolio.rate(quotes, "EUR", "JPY") == pytest.approx(1.2 * 150)


def test_closure_purge_restore_and_name_reuse(site, monkeypatch):
    host, new = site
    f = host.app.state.feed
    a, b, ops, other = map(new, ["alice", "bob", "admin", "alice"])
    tick = prices(f, monkeypatch)
    assert book(a, initial=100000) == 1 and book(b, initial=100000) == 2
    order(a, "long", "EUR_USD")
    order(b, "long", "EUR_USD", ident=2)
    tick("EUR_USD", 1.1, 1.1002)
    order(a, "short", "GBP_USD", 2)
    assert a.post(
        "/api/lab/model",
        json={"provider": "deepseek", "model": "fixture", "key": "test-token"},
    ).is_success
    assert a.post("/api/training", json={"snapshot": 1, "length": 10}).is_success
    assert a.post(
        "/api/lab/accounts",
        json={"snapshot": 1, "kind": "paper", "origin": "CNY", "target": "USD"},
    ).is_success
    assert a.put("/api/book", json={"bonds": [], "version": 0}).is_success
    uid, original = f.ledger.books[1]
    path = "/api/admin/members"
    r = next(r for r in ops.get(path).json() if r["login"] == "alice")
    assert set(r) == {"login", "created", "seen", "deadline"}
    cmd = {"login": "alice", "created": r["created"], "password": PWD}
    assert ops.post(path, json=dict(cmd, password="wrong")).status_code == 403
    assert ops.post(path, json=dict(cmd, login="admin")).status_code == 403
    assert b.post(path, json=cmd).status_code == 403
    assert b.post("/api/close-account", json=cmd).status_code == 403
    assert ops.post(path, json=dict(cmd, restore=True)).status_code == 409
    assert a.get("/api/session/check").is_success
    assert ops.post(path, json=cmd).is_success
    assert (
        a.get("/api/book").status_code
        == other.get("/api/live/status").status_code
        == 401
    )
    assert not advisor.SESSIONS and not f.ledger.pending
    assert (
        a.post("/api/login", json={"login": "alice", "password": PWD}).status_code
        == 401
    )
    f.ledger = intraday.Ledger()
    tick("EUR_USD", 1.135, 1.1352)
    assert uid in f.ledger.frozen and f.ledger.books[1][1] == original
    assert state(b)["equity"] > 100000
    latest = store.market()
    latest.pop("id")
    store.save_market(latest)
    with store.engine.connect() as db:
        assert db.scalar(select(store.simulations.c.version)) == 1
    assert ops.post(path, json=dict(cmd, restore=True)).is_success
    a = new("alice")
    assert a.get("/api/session").json()["paused"]
    assert a.get("/api/live/status").status_code == 403
    assert a.post("/api/resume", json={}).is_success
    assert state(a)["positions"][0]["ticket"] == 1
    order(a, "close", "EUR_USD", 2, ticket=1)
    tick("EUR_USD", 1.115, 1.1152)
    assert state(a)["trades"] == 1
    assert a.post("/api/close-account", json=cmd).is_success
    assert a.get("/api/book").status_code == 401
    with store.engine.begin() as db:
        db.execute(update(store.pauses).values(deadline=1))
    assert ops.post(path, json=dict(cmd, restore=True)).status_code == 409
    accounts.purge(f)
    assert list(f.ledger.books) == [2] and state(b)["id"] == 2
    assert store.market()["id"] == 2
    with store.engine.connect() as db:
        assert not db.scalar(
            select(accounts.users.c.login).where(accounts.users.c.uid == uid)
        )
        for table in (
            training.games,
            store.simulations,
            store.research_log,
            intraday.deals,
        ):
            assert db.execute(select(table)).first() is None
        assert db.execute(select(store.books)).first() is None
    code = ops.post("/api/admin/invites", json={}).json()["code"]
    sign(host, "alice", code=code)
    assert host.get("/api/book").json()["version"] == 0
    assert not host.get("/api/live/status").json()["accounts"]
    assert not host.get("/api/training").json()


def test_blind_api_never_sends_future_or_private_metadata(site):
    _, new = site
    a, b, ops = map(new, ["alice", "bob", "admin"])
    path = "/api/training"
    first = a.post(path, json={"snapshot": 1, "length": 12}).json()

    def check(value):
        text = json.dumps(value)
        assert not any(
            key in text
            for key in [
                "2025-",
                "USD",
                "CNY",
                "snapshot",
                "symbol",
                "start",
                "date",
                "units",
                "prices",
                "cursor",
                "day",
                "exitPrice",
                "future",
            ]
        )

    check(first)
    assert len(first["path"]) == first["warm"] + 1 and first["step"] == 0
    assert first["path"][0][1] == pytest.approx(100)
    game = path + "/" + str(first["id"])
    for method in ("get", "post"):
        assert getattr(ops, method)(game).status_code == 403
    assert b.get(path).json() == [] and b.get(game).status_code == 404
    assert b.post(game, json={"action": "finish", "version": 1}).status_code == 404
    assert a.get("/api/lab/accounts").json() == []
    assert a.get("/api/lab/accounts/1").status_code == 404
    assert (
        a.post(game, json={"action": "next", "cursor": 99, "version": 1}).status_code
        == 422
    )
    cmd = {"action": "long", "version": 1, "terms": {"leverage": 2}}
    after = a.post(game, json=cmd).json()
    check(after)
    check(a.get(path).json())
    assert after["positions"][0]["entryStep"] == 1
    assert after["step"] == 1 and len(after["path"]) == len(first["path"]) + 1
    assert a.post(game, json=cmd).status_code == 409
    assert new("alice").get(game + "?reveal=1&end=999999").json() == after
    next_step = a.post(
        game, json={"action": "close", "version": 2, "ticket": 1, "percent": 30}
    ).json()
    check(next_step)
    assert len(next_step["positions"]) == len(next_step["history"]) == 1
    end = a.post(game, json={"action": "finish", "version": 3}).json()
    assert end["done"] and end["symbol"] in ("CNY_USD", "USD_CNY")
    assert (
        len(end["path"]) == len(next_step["path"]) and end["end"] == end["path"][-1][0]
    )
    assert not end["positions"] and end["cost"] > 0 and end["trades"] == 2
    assert end["step"] == 2 and end["length"] == 12
    assert a.post(game, json={"action": "next", "version": 4}).status_code == 422


def test_unseen_future_has_no_effect_and_final_day_trades(site):
    m = store.market()
    cfg = training.Setup(
        mode="open",
        start="2025-03-01",
        end="2025-03-06",
        origin="CNY",
        target="USD",
        snapshot=1,
        spread=0,
    )
    m["onshore"]["series"]["h10"].update({"2025-03-02": 7.2, "2025-03-03": 7.25})
    x = training.initialize(cfg, m)
    y = deepcopy(x)
    x["mode"] = y["mode"] = "dates"
    y["prices"][-1] = ("2025-03-06", 9.123456789)
    for i in range(5):
        assert training.view(x, 1, i) == training.view(y, 1, i)
        assert "9.123456789" not in json.dumps(training.view(y, 1, i))
        cmd = training.Move(
            version=1, action="long" if i == 0 else "next", terms=paper.Terms()
        )
        for state in (x, y):
            training.advance(state, cmd)
    assert x["done"] and y["done"] and x["balance"] != y["balance"]
    assert y["history"][0]["price"] == 7.2
    assert y["history"][0]["exit"] == 9.123456789
    assert training.view(y, 1, 6)["benchmarks"]["long"] == pytest.approx(
        round(100000 * 9.123456789 / 7.2, 2)
    )


def test_chosen_dates_and_open_review(site):
    _, new = site
    a = new("alice")
    cfg = {"snapshot": 1, "start": "2025-03-12", "end": "2025-03-18", "mode": "dates"}
    blind = a.post("/api/training", json=cfg).json()
    assert blind["length"] == 6 and "symbol" not in blind
    free = a.post(
        "/api/training", json=dict(cfg, mode="open", origin="USD", target="CNY")
    ).json()
    assert free["symbol"] == "CNY_USD" and free["start"] == free["end"] == cfg["start"]
    assert a.post("/api/training", json=dict(cfg, end="2026-01-01")).status_code == 422
    assert (
        a.post("/api/training", json={"snapshot": 1, "length": 120}).status_code == 422
    )


def test_invite_cannot_be_consumed_twice_concurrently(site):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from fastapi.testclient import TestClient

    host, new = site
    ops = new("admin")
    base = "/api/admin/invites"
    code = ops.post(base, json={}).json()["code"]
    barrier = Barrier(2)

    def activate(name):
        client = TestClient(host.app, headers={"X-Bond-Desk": "1"})
        barrier.wait(timeout=10)
        return client.post(
            "/api/login", json={"login": name, "password": PWD, "code": code}
        ).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        attempts = dict(
            zip(
                ("first", "second"),
                pool.map(activate, ("first", "second")),
                strict=True,
            )
        )
    assert sorted(attempts.values()) == [200, 401]
    [row] = ops.get(base).json()
    assert row["status"] == "used" and attempts[row["login"]] == 200


def test_partial_close_allocates_opening_fee_and_financing():
    a = portfolio.init(
        {
            "initial": 20000,
            "currency": "USD",
            "kind": "intraday",
            "lotSize": 25000,
            "leverage": 10,
            "financing": 3.65,
            "fee": 4,
        }
    )
    quotes = {"EUR_USD": {"bid": 0.9998, "ask": 1, "active": True}}
    order = {
        "symbol": "EUR_USD",
        "stop": 0,
        "take": 0,
        "action": "long",
        "lots": 0.4,
    }
    p = portfolio.enter(a, order, quotes, "2026-01-01")
    quotes["EUR_USD"].update(bid=1.0100, ask=1.0102)
    portfolio.risk(a, quotes, "2026-01-03", "EUR_USD")
    leg = portfolio.leave(a, p, quotes, "2026-01-03", "部分平仓", lots=0.1)
    assert (leg["fees"], leg["financing"], leg["pnl"]) == (5, 0.50, 19.50)
    assert (p["entryFee"], p["margin"], p["units"]) == (3, 750, 7500)
    portfolio.risk(a, quotes, "2026-01-05", "EUR_USD")
    tail = portfolio.leave(a, p, quotes, "2026-01-05", "手动平仓")
    assert (tail["fees"], tail["financing"], tail["pnl"]) == (7, 3, 65)
    # 100 gross - 4 entry - 2 x 4 exits - 0.5 - 3 holding costs.
    assert portfolio.totals(a)["free"] == a["balance"] == 20084.50


def test_basic_auth_is_not_a_login(site):
    host, _ = site
    assert host.get("/api/book", auth=("alice", PWD)).status_code == 401


def test_fixed_multi_pair_stopout_waits_for_fresh_marks_across_restart(
    site, monkeypatch
):
    host, new = site
    a = new("alice")
    feed = host.app.state.feed
    tick = prices(feed, monkeypatch)
    book(a, leverage=500, initial=1000, lotSize=10000)
    order(a, "long", "EUR_USD", lots=1)
    tick("EUR_USD", 1.1, 1.1)
    order(a, "short", "GBP_USD", 2, lots=1)
    tick("GBP_USD", 1.25, 1.25)
    tick("EUR_USD", 1.001, 1.001)
    s = state(a)
    assert s["equity"] == 10 and s["free"] < 0 and len(s["positions"]) == 2
    tick("EUR_USD", 0.99, 0.99, 31)
    assert state(a)["stale"] and state(a)["trades"] == 0
    feed.ledger = intraday.Ledger()
    tick("GBP_USD", 1.25, 1.25)
    assert state(a)["balance"] == -100 and state(a)["trades"] == 2
    assert len(a.get("/api/live/accounts/1/trades").json()) == 2
    feed.ledger = intraday.Ledger()
    tick("GBP_USD", 1.25, 1.25)
    assert state(a)["trades"] == 2


def test_partial_lots_no_dust_and_persisted_ticket(site, monkeypatch):
    host, new = site
    a, b = new("alice"), new("bob")
    feed = host.app.state.feed
    tick = prices(feed, monkeypatch)
    book(a, initial=100000, lotSize=20000, leverage=20, fee=2)
    order(a, "short", "EUR_USD", lots=0.31)
    tick("EUR_USD", 1.1, 1.1002)
    before = state(a)
    assert before["margin"] == 341
    for amount in (0, 0.001, 0.315, None, 0.32):
        order(
            a,
            "close",
            "EUR_USD",
            2,
            422 if amount is not None and amount < 0.32 else 409,
            ticket=1,
            lots=amount,
        )
    assert state(a)["pending"] is None
    order(b, "close", "EUR_USD", 2, 404, ticket=1, lots=0.1)
    order(a, "close", "EUR_USD", 2, ticket=1, lots=0.10)
    assert state(a)["positions"][0]["lots"] == 0.31
    tick("EUR_USD", 1.0898, 1.09)
    assert state(a)["balance"] == 100000 + 20 - 0.65 - 2
    feed.ledger = intraday.Ledger()
    for version, size, remaining in [(3, 0.2, 0.01), (4, 0.01, 0)]:
        order(a, "close", "EUR_USD", version - 1, 409, ticket=1, lots=size)
        order(a, "close", "EUR_USD", version, ticket=1, lots=size)
        tick("EUR_USD", 1.0898, 1.09)
        after = state(a)
        assert after["margin"] == remaining * 1100
        if remaining:
            p = after["positions"][0]
            assert (p["ticket"], p["lots"], p["units"], p["price"]) == (
                1,
                0.01,
                200,
                1.1,
            )
    assert not after["positions"] and after["balance"] == 100054
    rows = a.get("/api/live/accounts/1/trades").json()
    assert [r["lots"] for r in rows] == [0.01, 0.20, 0.10]
    assert sum(r["fees"] for r in rows) == pytest.approx(8)
    assert sum(r["units"] for r in rows) == 6200


def test_live_delete_with_open_ticket_pending_order_and_history(site, monkeypatch):
    host, new = site
    a, b, admin = map(new, ["alice", "bob", "admin"])
    feed = host.app.state.feed
    tick = prices(feed, monkeypatch)
    assert book(a, initial=100000) == 1 and book(b, initial=100000) == 2
    order(b, "short", "EUR_USD", ident=2)
    order(a, "long", "EUR_USD")
    tick("EUR_USD", 1.1, 1.1002)
    order(a, "close", "EUR_USD", 2, ticket=1, lots=0.05)
    tick("EUR_USD", 1.11, 1.1102)
    tick("EUR_USD", 1.11, 1.1102, elapsed=61)
    order(a, "close", "EUR_USD", 3, ticket=1, lots=0.05)
    assert state(a)["pending"] == "close"
    url = "/api/live/accounts/1?version=3"
    assert b.delete(url).status_code == 404
    assert admin.delete(url).status_code == 403
    assert a.delete(url[:-1] + "2").status_code == 409
    assert a.delete(url, headers={"X-Workspace": "invalid"}).status_code == 401
    assert a.get("/api/live/accounts/1/trades").json()
    assert len(a.get("/api/live/accounts/1/equity").json()) >= 2
    assert a.delete(url).is_success
    assert a.delete(url).status_code == 404
    assert 1 not in feed.ledger.pending and 1 not in feed.ledger.messages
    tick("EUR_USD", 1.12, 1.1202)
    feed.ledger = intraday.Ledger()
    assert a.get("/api/live/status").json()["accounts"] == []
    assert state(b)["positions"][0]["lots"] == 0.1
    with store.engine.connect() as db:
        for t in (intraday.equity_minutes, intraday.deals):
            assert not db.execute(select(t).where(t.c.book == 1)).first()
    assert b.delete("/api/live/accounts/2?version=2").is_success
    assert book(a) > 2
    assert state(a)["trades"] == 0


@pytest.mark.parametrize("old", ["user_invites", "intraday_accounts"])
def test_fresh_install_refuses_to_modify_incompatible_database(
    tmp_path, monkeypatch, old
):
    from sqlalchemy import create_engine, inspect

    db = create_engine("sqlite:///" + str(tmp_path / "incompatible.db"))
    monkeypatch.setattr(store, "engine", db)
    with db.begin() as conn:
        conn.exec_driver_sql(f"CREATE TABLE {old} (code TEXT)")
        conn.exec_driver_sql(f"INSERT INTO {old} VALUES ('untouched')")
    with pytest.raises(RuntimeError, match="空数据库"):
        store.initialize()
    assert inspect(db).get_table_names() == [old]
    with db.connect() as conn:
        assert conn.exec_driver_sql(f"SELECT code FROM {old}").scalar() == "untouched"


def test_close_by_direction_fifo_with_hedge_and_restart(site, monkeypatch):
    host, new = site
    alice, bob = new("alice"), new("bob")
    feed = host.app.state.feed
    tick = prices(feed, monkeypatch)
    book(alice, initial=100000, lotSize=10000, fee=1)
    for version, (action, pair, lots, bid) in enumerate(
        [
            ("long", "EUR_USD", 0.1, 1.0998),
            ("short", "EUR_USD", 0.3, 1.12),
            ("long", "GBP_USD", 0.4, 1.25),
            ("long", "EUR_USD", 0.2, 1.1998),
        ],
        1,
    ):
        order(alice, action, pair, version, lots=lots)
        tick(pair, bid, bid + 0.0002)

    def close(side=1, amount=0.2, **extra):
        order(alice, "close", "EUR_USD", 5, 409, side=side, lots=amount, **extra)

    close(side=None)
    close(side=0)
    close(ticket=1)
    close(amount=0.31)
    order(bob, "close", "EUR_USD", 5, 404, side=1)
    order(alice, "close", "EUR_USD", 4, 409, side=1)
    order(alice, "close", "EUR_USD", 5, side=1, lots=0.2)
    tick("GBP_USD", 1.25, 1.2502)
    assert len(state(alice)["positions"]) == 4
    tick("EUR_USD", 1.15, 1.1502)
    after = state(alice)
    assert after["message"] == "部分平仓已成交"
    # 1000 units at +0.05 and 1000 at -0.05. Entry fees 1 + .50, two exits.
    assert after["balance"] == 99996.5
    assert after["margin"] == 956.08
    assert [(p["ticket"], p["lots"]) for p in after["positions"]] == [
        (2, 0.3),
        (3, 0.4),
        (4, 0.1),
    ]
    rows = alice.get("/api/live/accounts/1/trades").json()
    assert [(p["ticket"], p["lots"], p["exit"]) for p in rows] == [
        (4, 0.1, 1.15),
        (1, 0.1, 1.15),
    ]
    feed.ledger = intraday.Ledger()
    order(alice, "close", "EUR_USD", 7, side=-1, lots=0.3)
    tick("EUR_USD", 1.15, 1.1502)
    assert [p["ticket"] for p in state(alice)["positions"]] == [3, 4]
    order(alice, "long", "EUR_USD", 8, lots=0.05)
    tick("EUR_USD", 1.15, 1.1502)
    order(alice, "close", "EUR_USD", 9, side=1, lots=0.15)
    tick("EUR_USD", 1.15, 1.1502)
    assert state(alice)["message"] == "平仓已成交"
    assert [p["ticket"] for p in state(alice)["positions"]] == [3]


def test_direction_close_is_atomic_on_failed_split(site, monkeypatch):
    host, new = site
    alice = new("alice")
    feed = host.app.state.feed
    tick = prices(feed, monkeypatch)
    book(alice, initial=100000, lotSize=1000, leverage=500)
    for version in (1, 2):
        order(alice, "long", "EUR_USD", version, lots=0.02)
        tick("EUR_USD", 0.2498, 0.25)
    # Each .02 ticket holds one cent of margin, too small to split.
    order(alice, "close", "EUR_USD", 3, side=1, lots=0.03)
    tick("EUR_USD", 0.2498, 0.25)
    after = state(alice)
    assert after["message"] == "部分平仓金额过小"
    assert after["version"] == 3 and after["balance"] == 100000
    assert [p["lots"] for p in after["positions"]] == [0.02, 0.02]
    assert not alice.get("/api/live/accounts/1/trades").json()


def test_ticket_stop_preempts_pending_direction_close(site, monkeypatch):
    host, new = site
    alice = new("alice")
    tick = prices(host.app.state.feed, monkeypatch)
    book(alice)
    order(alice, "long", "EUR_USD", stop=1)
    tick("EUR_USD", 1.0998, 1.1)
    order(alice, "long", "EUR_USD", 2, stop=5)
    tick("EUR_USD", 1.0998, 1.1)
    order(alice, "close", "EUR_USD", 3, side=1, lots=0.2)
    tick("EUR_USD", 1.08, 1.0802)
    after = state(alice)
    assert after["message"] == "止损" and after["pending"] is None
    assert [(p["ticket"], p["stop"], p["lots"]) for p in after["positions"]] == [
        (2, 5, 0.1)
    ]
    tick("EUR_USD", 1.08, 1.0802)
    assert state(alice)["trades"] == 1
