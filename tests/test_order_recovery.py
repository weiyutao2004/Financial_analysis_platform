"""Deterministic end-to-end HTTP requests with a controlled FX stream clock."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime

import pytest
from sqlalchemy import event, select
from test_release import book, state

from server import intraday, live, store

pytest_plugins = ("test_workspaces",)
symbol = "EUR_USD"
url = "/api/live/accounts/1"
buy = {
    "requestId": "trade-0001",
    "version": 1,
    "action": "long",
    "lots": 0.1,
    "symbol": symbol,
}


@pytest.fixture
def desk(site, monkeypatch):
    host, login = site
    owner, other, admin = map(login, ("alice", "bob", "admin"))
    now = [1750000000.0]
    monkeypatch.setattr(live, "time", lambda: now[0])
    feed = host.app.state.feed
    feed.discover(
        {k: {"digits": 5, "pip": 0.0001} for k in (symbol, "EUR_GBP", "GBP_USD")}
    )

    def tick(dt=0, bid=1.1, ask=1.1002, active=True, stream=True, s=symbol, lag=0):
        now[0] += dt
        stamp = now[0] - lag
        feed.ingest(
            {
                "symbol": s,
                "bid": bid,
                "ask": ask,
                "active": active,
                "time": datetime.fromtimestamp(stamp, UTC).isoformat(),
                "ts": stamp,
            },
            stream=stream,
        )

    tick()
    return owner, other, admin, feed, now, tick


def submit(client, cmd=buy):
    r = client.post(url, json=cmd)
    assert r.is_success, r.text
    return r.json()["order"]


def log(client):
    return client.get(url + "/orders").json()


@pytest.mark.parametrize(
    ("mode", "downtime", "expected"),
    [
        ("timed", 3, "filled"),
        ("timed", 5, "expired"),
        ("timed", 120, "expired"),
        ("next", 172800, "filled"),
    ],
)
def test_outage_restart_and_retry(desk, mode, downtime, expected):
    a, b, admin, feed, now, tick = desk
    book(a, fee=1, waitMode=mode)
    first = submit(a)
    assert first["state"] == "pending"
    assert first["until"] == (now[0] + 5 if mode == "timed" else None)
    assert (
        b.get(url + "/orders").status_code == 404
        and admin.get(url + "/orders").status_code == 403
    )
    assert b.post(url, json=buy).status_code == 404
    feed.disconnect("offline")
    now[0] += downtime
    feed.ledger = intraday.Ledger()
    assert bool(state(a)["order"]) == (expected == "filled")
    tick(stream=False)  # REST bootstrap is never a fill
    assert not state(a)["positions"]
    tick(0.1, 1.101, 1.1013)
    result = submit(a)
    assert result["state"] == expected
    assert log(a) == [result]
    if expected == "filled":
        assert result["fill"]["price"] == 1.1013
        assert state(a)["equity"] == 9995
    feed.ledger = intraday.Ledger()
    tick(0.5)
    assert len(state(a)["positions"]) == int(expected == "filled")
    assert submit(a) == result
    assert a.post(url, json=buy | {"lots": 0.2}).status_code == 409


def test_cancel_stale_retry_and_reconnect(desk):
    a, _, _, feed, _, tick = desk
    book(a, waitMode="next")
    submit(a)
    tick(1, active=False)
    assert state(a)["pending"]
    feed.disconnect("outage")
    cancel = buy | {"action": "cancel"}
    assert submit(a, cancel)["state"] == "cancelled"
    feed.ledger = intraday.Ledger()
    tick(1)
    assert not state(a)["positions"]
    submit(a, buy | {"requestId": "trade-0002"})
    assert submit(a, cancel)["state"] == "cancelled"  # never affects the replacement
    tick(120, lag=60)
    assert state(a)["pending"] and not state(a)["positions"]
    tick(0.1)
    assert state(a)["positions"][0]["price"] == 1.1002
    assert {o["state"] for o in log(a)} == {"cancelled", "filled"}


def test_duplicate_requests_and_close_pnl(desk):
    a, _, _, feed, _, tick = desk
    book(a, waitMode="next", fee=1)
    with ThreadPoolExecutor(4) as pool:
        queued = list(pool.map(lambda _: submit(a), range(4)))
    assert queued == [queued[0]] * 4
    tick(1)
    tick()
    assert len(state(a)["positions"]) == 1 and len(log(a)) == 1
    cmd = buy | {"action": "close", "version": 2, "requestId": "close-001", "ticket": 1}
    submit(a, cmd)
    feed.disconnect("unavailable")
    feed.ledger = intraday.Ledger()
    tick(60, 1.102, 1.1022)
    assert submit(a, cmd)["state"] == "filled"
    feed.ledger = intraday.Ledger()
    tick(5)
    # (1.1020 - 1.1002) * 10,000 units less two one-dollar fees
    assert state(a)["equity"] == 10016 and state(a)["balance"] == 10016
    assert state(a)["trades"] == 1 and len(log(a)) == 2
    assert a.get(url + "/trades").json()[0]["pnl"] == 16


def test_wait_for_valid_conversion_then_new_instrument_tick(desk):
    a, _, _, _, _, tick = desk
    book(a, waitMode="next")
    tick(s="GBP_USD")
    tick(s="EUR_GBP")
    submit(a, buy | {"symbol": "EUR_GBP"})
    tick(35, s="EUR_GBP")
    assert state(a)["pending"]
    tick(1, s="GBP_USD")
    assert state(a)["pending"]
    tick(1, s="EUR_GBP")
    assert log(a)[0]["state"] == "filled"


def test_rollback_mid_fill_and_recover(desk):
    a, _, _, feed, _, tick = desk
    book(a, waitMode="next")
    submit(a)

    def interrupted(conn, cursor, sql, *args):
        if sql.startswith("UPDATE intraday_accounts"):
            raise RuntimeError("simulated interruption")

    event.listen(store.engine, "before_cursor_execute", interrupted)
    try:
        with pytest.raises(RuntimeError, match="interruption"):
            tick(1)
    finally:
        event.remove(store.engine, "before_cursor_execute", interrupted)
    feed.ledger = intraday.Ledger()
    assert not state(a)["positions"] and log(a)[0]["state"] == "pending"
    tick(1)
    assert log(a)[0]["state"] == "filled"
    with store.engine.connect() as db:
        assert len(db.scalar(select(intraday.books.c.payload))["positions"]) == 1


def test_margin_recheck_after_jump(desk):
    a, _, _, feed, _, tick = desk
    book(a, waitMode="next", initial=1200)
    submit(a)
    tick(120, 1.3, 1.3002)
    assert log(a)[0]["state"] == "rejected"
    feed.ledger = intraday.Ledger()
    tick(1)
    assert not state(a)["positions"] and state(a)["equity"] == 1200


def test_quote_age_does_not_extend_wait_or_authorize_pre_order_prices(desk):
    client, _, ops, feed, now, tick = desk
    book(client, waitSeconds=5)
    for _ in range(3):
        now[0] += 9
        feed.ingest(None)  # Active connection, quiet instrument.
    order = submit(client)
    assert order["until"] == now[0] + 5
    tick(1, lag=10)  # New to the stream, but older than the submitted order.
    assert state(client)["order"] and not state(client)["positions"]
    assert ops.put("/api/admin/quote-policy", json={"seconds": 90}).is_success
    tick(4)
    assert log(client)[0]["state"] == "expired"
    assert not state(client)["positions"]
    submit(client, buy | {"requestId": "trade-0002"})
    tick(4.99)
    assert len(state(client)["positions"]) == 1


def test_risk_exit_preempts_restored_order(desk):
    a, _, _, feed, _, tick = desk
    book(a, waitMode="next")
    submit(a, buy | {"stop": 1})
    tick(1)
    followup = buy | {"requestId": "trade-0002", "version": 2}
    submit(a, followup)
    feed.disconnect("weekend")
    feed.ledger = intraday.Ledger()
    tick(172800, 1.08, 1.0802)
    assert not state(a)["positions"]
    assert submit(a, followup)["state"] == "cancelled"
    assert state(a)["equity"] == 9798
    assert [x["reason"] for x in a.get(url + "/trades").json()] == ["止损"]
    feed.ledger = intraday.Ledger()
    tick(1)
    assert not state(a)["positions"] and state(a)["trades"] == 1
