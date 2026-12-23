"""Read-only transport, feed integrity and paper execution tests."""

import asyncio
import json
import secrets
from datetime import UTC, datetime

import httpx
import pytest
from fastapi.testclient import TestClient
from session_client import sign_in
from sqlalchemy import create_engine
from starlette.websockets import WebSocketDisconnect

from server import intraday, live, main, oanda, store

BASE = 1735689600
PAIR = "EUR_USD"
ID = "101-001-0000000-001"
INFO = {PAIR: {"digits": 5, "pip": 0.0001}}
URL = "/api/live"
TERMS = {"lots": 0.1}


@pytest.fixture
def fixture(tmp_path, monkeypatch):
    monkeypatch.setattr(
        store, "engine", create_engine("sqlite:///" + str(tmp_path / "live.db"))
    )
    now = [BASE]
    monkeypatch.setattr(live, "time", lambda: now[0])
    with TestClient(main.app, headers={"X-Bond-Desk": "1"}) as c:
        sign_in(c)
        feed = main.app.state.feed
        feed.discover(INFO)
        yield c, feed, now


def row(t, bid=1.0998, ask=1.1, active=True):
    return {
        "time": datetime.fromtimestamp(t, UTC).isoformat(),
        "instrument": PAIR,
        "type": "PRICE",
        "tradeable": active,
        "bids": [{"price": str(bid), "liquidity": 1000}],
        "asks": [{"price": str(ask), "liquidity": 1000}],
    }


def tick(fixture, seconds, bid=1.0998, ask=1.1, active=True):
    _, feed, now = fixture
    now[0] = BASE + seconds
    feed.ingest(oanda.quote(row(now[0], bid, ask, active)))


def create(c, **params):
    r = c.post(
        URL + "/accounts",
        json={"symbol": PAIR, "initial": 11000, "leverage": 5} | params,
    )
    assert r.status_code == 200
    return r.json()["id"]


def send(c, action="long", version=1, status=200, ident=1, terms=None):
    resp = c.post(
        f"{URL}/accounts/{ident}",
        json={
            "requestId": secrets.token_hex(8),
            "action": action,
            "version": version,
            **TERMS,
            **(terms or {}),
        },
    )
    assert resp.status_code == status, resp.text


def account(c):
    return c.get(URL + "/status").json()["accounts"][0]


def test_config_is_optional_private_and_validated(monkeypatch):
    assert oanda.settings() is None
    oanda.CONFIG.with_suffix(".env").write_text("OANDA_API_TOKEN=obsolete")
    assert oanda.settings() is None
    monkeypatch.setenv("OANDA_API_TOKEN", "temp-secret")
    monkeypatch.setenv("OANDA_INSTRUMENTS", "eur/usd,USD_CNH")
    cfg = oanda.settings()
    assert cfg.symbols == ("EUR_USD", "USD_CNH") and cfg.token not in repr(cfg)
    monkeypatch.setenv("OANDA_API_TOKEN", "from-environment")
    assert oanda.settings().token == "from-environment"
    monkeypatch.setenv("OANDA_ACCOUNT_ID", "../accounts")
    with pytest.raises(oanda.FeedError):
        oanda.settings()
    monkeypatch.delenv("OANDA_ACCOUNT_ID")
    monkeypatch.setenv("OANDA_INSTRUMENTS", "EUR_USD/../pricing")
    with pytest.raises(oanda.FeedError):
        oanda.settings()


def raw_bar():
    return {
        "time": "2025-01-01T00:00:00.000000000Z",
        "complete": True,
        "volume": 45,
        **{
            key: {
                "o": str(v),
                "h": str(v + 0.001),
                "l": str(v - 0.002),
                "c": str(v + 0.0005),
            }
            for key, v in (("bid", 1.1), ("ask", 1.1002), ("mid", 1.1001))
        },
    }


def test_practice_read_only_discovery_stream_and_probe(capsys):
    cfg = oanda.Settings("private-fixture-token")
    calls = []

    def handler(req):
        assert req.method == "GET" and req.url.scheme == "https"
        assert req.headers["Authorization"] == "Bearer " + cfg.token
        assert cfg.token not in str(req.url)
        calls.append(req.url.path)
        if req.url.path.endswith("/stream"):
            assert req.url.host == "stream-fxpractice.oanda.com"
            return httpx.Response(
                200, text=json.dumps(row(BASE)) + '\n{"type":"HEARTBEAT"}\n'
            )
        assert req.url.host == "api-fxpractice.oanda.com"
        if req.url.path == "/v3/accounts":
            return httpx.Response(200, json={"accounts": [{"id": ID}]})
        if req.url.path.endswith("/instruments"):
            return httpx.Response(
                200,
                json={
                    "instruments": [
                        {
                            "type": "CURRENCY",
                            "pipLocation": -4,
                            "displayPrecision": 5,
                            "name": PAIR,
                        },
                        {"type": "CFD", "name": "USD_CNH"},
                    ]
                },
            )
        if req.url.path.endswith("/pricing"):
            assert req.url.params["instruments"] == PAIR
            return httpx.Response(200, json={"prices": [row(BASE)]})
        assert req.url.path == "/v3/instruments/EUR_USD/candles"
        assert (
            req.url.params["price"] == "MBA" and req.url.params["granularity"] == "M1"
        )
        return httpx.Response(
            200, json={"instrument": PAIR, "granularity": "M1", "candles": [raw_bar()]}
        )

    asyncio.run(oanda.probe(cfg, httpx.MockTransport(handler)))
    log = capsys.readouterr().out
    assert len(calls) == 5 and "收到流式报价" in log
    assert cfg.token not in log and ID not in log


@pytest.mark.parametrize("code", [302, 401, 403, 429, 500])
def test_never_follows_redirects_or_echoes_errors(code):
    secret = "dummy-private"

    def handler(req):
        assert req.url.host == "api-fxpractice.oanda.com"
        return httpx.Response(
            code, headers={"Location": "https://example.org/"}, text=secret
        )

    with pytest.raises(oanda.FeedError) as err:
        asyncio.run(oanda.probe(oanda.Settings(secret), httpx.MockTransport(handler)))
    assert secret not in str(err.value)


def test_ambiguous_account_requires_explicit_selection():
    def handler(req):
        return httpx.Response(200, json={"accounts": [{"id": ID}, {"id": "101-002"}]})

    with pytest.raises(oanda.FeedError, match="多个"):
        asyncio.run(oanda.probe(oanda.Settings("test"), httpx.MockTransport(handler)))


def test_order_waits_for_new_quote_marking_cost_and_restart(fixture):
    c, f, now = fixture
    create(c, fee=1, financing=3.65)
    send(c, status=409)
    tick(fixture, 0)
    now[0] += 0.6
    send(c)
    send(c, status=409)
    f.ingest(oanda.quote(row(BASE + 0.4)))
    assert not account(c)["positions"]
    tick(fixture, 1)
    a = account(c)
    assert a["positions"][0]["price"] == 1.1 and a["margin"] == 2200
    assert a["floatPnl"] == -4 and a["equity"] == 10996
    send(c, version=1, status=409)
    # Twelve actual hours. Revisiting the same time does not double charge.
    f.ledger = intraday.Ledger()
    tick(fixture, 43201, 1.101, 1.102)
    a = account(c)
    assert a["gap"] and a["floatPnl"] == 7.45
    assert c.get(URL + "/accounts/1/equity").json() == [
        ["2025-01-01T00:00", 10996],
        ["2025-01-01T12:00", 11007.45],
    ]
    assert a["financing"] == 0.55
    send(c, "close", 2)
    assert account(c)["positions"]
    tick(fixture, 43202, 1.102, 1.103)
    tick(fixture, 43202, 1.2, 1.3)
    assert account(c)["balance"] == 11017.45
    fills = c.get(URL + "/accounts/1/trades").json()
    assert (
        len(fills) == 1
        and fills[0]["exit"] == 1.102
        and fills[0]["reason"] == "手动平仓"
    )
    assert fills[0]["gap"]


def test_short_uses_bid_and_ask(fixture):
    c, _, _ = fixture
    create(c)
    tick(fixture, 0)
    send(c, "short")
    tick(fixture, 1, 1.1, 1.1003)
    a = account(c)
    assert a["positions"][0]["price"] == 1.1 and a["floatPnl"] == -3
    send(c, "close", 2)
    tick(fixture, 2, 1.097, 1.098)
    assert account(c)["balance"] == 11020


@pytest.mark.parametrize(
    ("terms", "level", "why"),
    [
        (dict(TERMS, stop=0.1), 1.0989, "止损"),
        (dict(TERMS, take=0.1), 1.1011, "止盈"),
        ({"lots": 0.45, "stop": 1}, 0.85, "强制平仓"),
    ],
)
def test_intraminute_reversal_never_undoes_close(fixture, terms, level, why):
    c, _, _ = fixture
    create(c)
    tick(fixture, 0)
    send(c, terms=terms)
    tick(fixture, 0.25)
    tick(fixture, 0.50, level, level + 0.0001)
    tick(fixture, 0.75)
    assert not account(c)["positions"]
    r = c.get(URL + "/accounts/1/trades").json()
    assert len(r) == 1 and r[0]["reason"] == why and r[0]["exit"] == level


def test_stale_crossed_halted_and_lost_stream_never_fill(fixture):
    c, f, now = fixture
    create(c)
    tick(fixture, 0)
    send(c)
    tick(fixture, 5.1)
    assert account(c)["pending"] is None and not account(c)["positions"]
    send(c)
    f.disconnect("中断")
    send(c, status=409)
    # No execution while disconnected. A delayed reconnection cannot fill an expired order.
    tick(fixture, 6, active=False)
    assert account(c)["pending"] and not account(c)["positions"]
    tick(fixture, 10.1)
    assert not account(c)["positions"]
    send(c)
    tick(fixture, 11, active=False)
    assert account(c)["pending"]
    send(c, status=409)
    tick(fixture, 12, 1.2, 1.1)
    send(c, status=409)
    tick(fixture, 16)
    assert not account(c)["pending"] and not account(c)["positions"]
    now[0] += 31
    f.ingest(None)
    send(c, status=409)
    f.ingest(oanda.quote(row(now[0] + 10)))
    send(c, status=409)
    msg = row(now[0] + 1)
    msg["asks"] = []
    assert not oanda.quote(msg)["active"]


def test_stream_bars_are_corrected_without_rewriting_deals(fixture):
    c, f, _ = fixture
    create(c)
    tick(fixture, 0)
    send(c, terms=dict(TERMS, stop=0.2))
    tick(fixture, 1)
    tick(fixture, 2, 1.0999, 1.1003)
    f.ingest(oanda.quote(row(BASE + 1.5, 1.02, 1.03)))
    tick(fixture, 61)
    sampled = live.read_bars(PAIR)[BASE]
    assert sampled["count"] == 3 and not sampled["complete"]
    assert sampled["bid"] == [1.0998, 1.0999, 1.0998, 1.0999]
    assert sampled["mid"][1] == pytest.approx(1.1001)
    official = oanda.candle(raw_bar())
    f.refresh(PAIR, [dict(official, complete=False)])
    assert live.read_bars(PAIR)[BASE] == sampled
    f.refresh(PAIR, [official])
    f.refresh(PAIR, [official])
    assert live.read_bars(PAIR) == {BASE: official}
    assert c.get(URL + "/bars/EUR_USD").json()[0] == official
    assert account(c)["positions"]
    assert c.get(URL + "/bars/XXX_YYY").status_code == 404


def test_bad_candle_blocked():
    bar = raw_bar()
    bar["bid"]["h"] = "1"
    with pytest.raises(ValueError):
        oanda.candle(bar)
    with pytest.raises(ValueError):
        oanda.candle(dict(raw_bar(), time="2025-01-01T00:00:01Z"))
    with pytest.raises(ValueError):
        oanda.quote(row(BASE, "nan", 1.101))


def test_account_isolation_websocket_origin_and_permissions(fixture):
    c, _, _ = fixture
    create(c)
    tick(fixture, 0)
    sign_in(c, "bob", "user")
    assert c.get(URL + "/status").json()["accounts"] == []
    send(c, status=404)
    assert c.get(URL + "/accounts/1/trades").status_code == 404
    assert c.get(URL + "/accounts/1/equity").status_code == 404
    sign_in(c, "operator", "admin")
    assert c.post(URL + "/accounts", json={"symbol": PAIR}).status_code == 403
    with (
        pytest.raises(WebSocketDisconnect),
        c.websocket_connect(
            URL + "/ws?workspace=" + c.headers["X-Workspace"],
            headers={"origin": "https://other.invalid"},
        ),
    ):
        pass
    sign_in(c)
    with c.websocket_connect(
        URL + "/ws?workspace=" + c.headers["X-Workspace"],
        headers={"origin": "http://testserver"},
    ) as ws:
        result = ws.receive_json()
        assert len(result["accounts"]) == 1 and "token" not in json.dumps(result)


def test_invalid_symbols_and_orders(fixture):
    c, _, _ = fixture
    assert c.post(URL + "/accounts", json={"symbol": "USD_CNY"}).status_code == 422
    create(c)
    tick(fixture, 0)
    send(c, terms={"leverage": 101}, status=422)
    send(c, "close", status=409)
    send(c, terms={"stop": 0.001})
    tick(fixture, 0.25)
    assert not account(c)["positions"] and "点差" in account(c)["message"]


def test_restart_cache_is_view_only(fixture, monkeypatch):
    _, feed, _ = fixture
    feed.refresh(PAIR, [oanda.candle(raw_bar())])
    monkeypatch.setenv("OANDA_API_TOKEN", "placeholder")
    restarted = live.Feed()
    before = restarted.status("local")["pairs"][PAIR]
    assert before["cached"] and before["last"]["complete"]
    assert not before["tradable"]
    restarted.discover(INFO)
    restarted.ingest(oanda.quote(row(BASE)), stream=False)
    assert not restarted.status("local")["pairs"][PAIR]["tradable"]
    restarted.ingest(oanda.quote(row(BASE)))
    assert restarted.status("local")["pairs"][PAIR]["tradable"]


def test_stream_reconnects_and_resumes(fixture, monkeypatch):
    _, feed, _ = fixture
    feed.cfg = oanda.Settings("placeholder")
    connected = asyncio.Event()

    class Interrupted:
        def __init__(self, *_):
            self.pairs = INFO

        async def discover(self):
            return INFO

        async def snapshot(self):
            return []

        async def candles(self, symbol, count):
            return [oanda.candle(raw_bar())]

        async def stream(self):
            yield oanda.quote(row(BASE))
            if not feed.reconnects:
                raise oanda.FeedError("中断")
            connected.set()
            await asyncio.Event().wait()

    monkeypatch.setattr(oanda, "Practice", Interrupted)

    async def check():
        feed.start()
        try:
            await asyncio.wait_for(connected.wait(), 6)
            state = feed.status("local")
            assert state["reconnects"] == 1 and not state["error"]
            assert state["connected"] and state["pairs"][PAIR]["tradable"]
        finally:
            await feed.stop()
            feed.task = None

    asyncio.run(check())


def test_hidden_setup_roundtrip_and_permissions(monkeypatch, capsys):
    monkeypatch.setattr("sys.stdin.isatty", lambda: True)
    monkeypatch.setattr(oanda.getpass, "getpass", lambda _: "hidden-fixture")
    inputs = iter(["", "eur/usd"])
    monkeypatch.setattr("builtins.input", lambda _: next(inputs))
    from cryptography.fernet import Fernet

    monkeypatch.setenv("BOND_MASTER_KEY", Fernet.generate_key().decode())
    oanda.configure()
    assert b"hidden-fixture" not in oanda.CONFIG.read_bytes()
    assert not oanda.CONFIG.with_suffix(".env").exists()
    cfg = oanda.settings()
    assert cfg.token == "hidden-fixture" and cfg.symbols == (PAIR,)
    assert cfg.token not in capsys.readouterr().out
    if oanda.os.name == "posix":
        assert oanda.CONFIG.stat().st_mode & 0o777 == 0o600
        oanda.CONFIG.chmod(0o644)
        with pytest.raises(oanda.FeedError, match="chmod"):
            oanda.settings()


@pytest.mark.parametrize("delta", [0.02, 0, -0.02, -300])
def test_fixed_lots_stop_out_only_on_nonpositive_equity(fixture, delta):
    c, f, _ = fixture
    for bad in (
        {"leverage": 501},
        {"leverage": 0},
        {"lotSize": 0},
        {"liquidation": 25},
    ):
        assert (
            c.post(URL + "/accounts", json={"symbol": PAIR, **bad}).status_code == 422
        )
    create(c, leverage=500, lotSize=10000)
    tick(fixture, 0)
    for arg in (
        {"lots": 0.001},
        {"terms": {"leverage": 10}},
        {"allocation": 1},
        {"lotSize": 1000},
    ):
        send(c, terms=arg, status=422)
    send(c, terms={"lots": 10})
    tick(fixture, 1)
    a = account(c)
    assert a["margin"] == 220 and a["positions"][0]["leverage"] == 500
    assert a["equity"] == 10980
    send(c, version=2, terms={"lots": 10})
    tick(fixture, 2)
    send(c, version=3)
    px = 1.10 - (11000 - delta) / 200000
    tick(fixture, 3, px, px + 0.0001)
    s = account(c)
    assert s["equity"] == delta
    assert not s["pending"]
    if s["equity"] > 0:
        assert s["free"] < 0 and len(s["positions"]) == 2
        send(c, version=3, status=409)
    else:
        assert s["positions"] == [] and s["balance"] == s["equity"]
        f.ledger = intraday.Ledger()
        tick(fixture, 4)
        rows = c.get(URL + "/accounts/1/trades").json()
        assert len(rows) == 2 and all(r["reason"] == "强制平仓" for r in rows)


def test_margin_after_costs_and_last_cent(fixture):
    c, f, _ = fixture
    create(c, leverage=10)
    tick(fixture, 0)
    send(c, terms={"lots": 1})
    tick(fixture, 1)
    assert not account(c)["positions"] and "保证金" in account(c)["message"]
    send(c, terms={"lots": 0.5})
    tick(fixture, 2)
    tick(fixture, 3, 0.8800002, 0.8801)
    assert account(c)["equity"] == 0.01 and account(c)["margin"] == 5500
    f.ledger = intraday.Ledger()
    tick(fixture, 4, 0.8799998, 0.8801)
    assert account(c)["balance"] == -0.01 and not account(c)["positions"]


def test_partial_close_fee_can_force_exit_on_same_quote(fixture):
    c, _, _ = fixture
    create(c, leverage=100, fee=1)
    tick(fixture, 0)
    send(c, terms={"lots": 1})
    tick(fixture, 1)
    tick(fixture, 2, 0.99003, 0.9901)
    assert account(c)["equity"] == 1
    send(c, "close", version=2, terms={"lots": 0.5})
    tick(fixture, 3, 0.99003, 0.9901)
    state = account(c)
    assert state["balance"] == 0 and not state["positions"]
    fills = c.get(URL + "/accounts/1/trades").json()
    assert [r["reason"] for r in fills] == ["强制平仓", "部分平仓"]
    assert fills[0]["end"] == fills[1]["end"]


def test_account_wait_terms(fixture):
    c, f, _ = fixture
    for bad in [
        {"waitSeconds": 0},
        {"waitSeconds": 121},
        {"waitMode": "market"},
        {"waitSeconds": 1.1},
    ]:
        assert (
            c.post(URL + "/accounts", json={"symbol": PAIR, **bad}).status_code == 422
        )
    create(c)
    create(c, waitSeconds=7)
    create(c, waitMode="next")
    tick(fixture, 0)
    for i in (1, 2, 3):
        send(c, ident=i)
    assert [f.ledger.pending[i]["until"] for i in (1, 2, 3)] == [
        BASE + 5,
        BASE + 7,
        None,
    ]
    tick(fixture, 5)
    assert not account(c)["positions"]
    assert [
        len(item["positions"]) for item in c.get(URL + "/status").json()["accounts"]
    ] == [0, 1, 1]
    f.ledger = intraday.Ledger()
    assert [
        item["config"]["waitSeconds"]
        for item in c.get(URL + "/status").json()["accounts"]
    ] == [5, 7, None]
