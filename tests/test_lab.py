"""Independent journal checks. These tests do not contact a model provider."""

import json
from datetime import date, timedelta

import httpx
import pytest
from fastapi.testclient import TestClient
from session_client import sign_in
from sqlalchemy import create_engine

from server import advisor, main, paper, store

ROOT = "/api/lab"
ACCOUNTS = ROOT + "/accounts"
PAIR = {"origin": "CNY", "target": "USD"}
TERMS = {"leverage": 5, "allocation": 20}
INITIAL = dict(**PAIR, kind="paper", initial=10000, spread=0, snapshot=1)


def day(i):
    return (date(2024, 1, 1) + timedelta(days=i)).isoformat()


def market(prices):
    return {
        "asof": day(len(prices) - 1),
        "onshore": {"series": {"h10": {day(i): v for i, v in enumerate(prices)}}},
    }


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(
        store, "engine", create_engine("sqlite:///" + str(tmp_path / "lab.db"))
    )
    monkeypatch.setattr(advisor, "SESSIONS", {})
    monkeypatch.setenv("HENGCHUAN_AI_BASE_URL", "http://127.0.0.1:11434/v1")
    monkeypatch.setenv("HENGCHUAN_AI_MODEL", "local-test")
    monkeypatch.delenv("HENGCHUAN_AI_KEY", raising=False)

    def no_requests(*args, **kwargs):
        pytest.fail("Unexpected HTTP call")

    monkeypatch.setattr(httpx, "stream", no_requests)
    with TestClient(main.app) as c:
        sign_in(c)
        c.headers["X-Bond-Desk"] = "1"
        yield c


def account(c, **overrides):
    result = c.post(ACCOUNTS, json={**INITIAL, **overrides})
    assert result.status_code == 200, result.text
    return result.json()


def order(c, a, action, status=200, **kw):
    result = c.post(
        f"{ACCOUNTS}/{a['id']}",
        json=dict(version=a["version"], snapshot=a["snapshot"], action=action, **kw),
    )
    assert result.status_code == status, result.text
    return result.json()


def test_paper_marking_costs_and_stale_orders(client):
    store.save_market(market([7]))
    initial = account(client)
    a = order(client, initial, "long", terms=TERMS)
    assert a["position"]["notional"] == 10000
    assert (a["margin"], a["free"], a["ratio"]) == (2000, 8000, 500)
    order(client, initial, "long", 409, terms=TERMS)
    order(client, a, "short", 422, terms=TERMS)
    for _ in range(2):
        store.save_market(market([7, 7.2, 7.7]))
    updated = client.get(ACCOUNTS + "/1").json()
    assert updated["snapshot"] == 3
    assert updated["curve"] == [
        [day(0), 10000],
        [day(0), 10000],
        [day(1), 10285.71],
        [day(2), 11000],
    ]
    assert (updated["balance"], updated["floatPnl"]) == (10000, 1000)
    order(client, a, "close", 409)
    assert client.post(ACCOUNTS, json=INITIAL).status_code == 409
    closed = order(client, updated, "close")
    assert (closed["balance"], closed["free"], closed["wins"]) == (11000, 11000, 1)
    assert closed["position"] is None
    assert client.get(ACCOUNTS + "/1").json() == closed


def test_short_fees_round_trip_and_elapsed_days(client):
    store.save_market(market([7]))
    a = order(
        client, account(client, fee=1, financing=3.65, spread=10), "short", terms=TERMS
    )
    assert a["position"]["price"] == pytest.approx(6.993)
    assert a["floatPnl"] == -22.02
    friday = market([7, 7, 7, 6.9])
    del friday["onshore"]["series"]["h10"][day(1)]
    del friday["onshore"]["series"]["h10"][day(2)]
    store.save_market(friday)
    a = client.get(ACCOUNTS + "/1").json()
    assert a["financing"] == 3
    assert a["exitPrice"] == pytest.approx(6.9069)
    expected = round(10000 * (1 - 6.9069 / 6.993) - 2 - 3, 2)
    assert a["floatPnl"] == expected
    assert order(client, a, "close")["history"][0]["pnl"] == expected


@pytest.mark.parametrize(
    ("middle", "params", "reason", "balance"),
    [
        (6.79, {"leverage": 20, "allocation": 100, "stop": 1}, "强制平仓", 4000),
        (6.30, {"leverage": 20, "allocation": 100}, "强制平仓", -10000),
        (6.93, {**TERMS, "stop": 1}, "止损", 9900),
        (7.07, {**TERMS, "take": 1}, "止盈", 10100),
    ],
)
def test_all_quotes_between_refreshes_are_processed(
    client, middle, params, reason, balance
):
    store.save_market(market([7]))
    order(client, account(client), "long", terms=params)
    store.save_market(market([7, middle, 7]))
    a = client.get(ACCOUNTS + "/1").json()
    assert a["position"] is None and len(a["history"]) == 1
    row = a["history"][0]
    assert (row["end"], row["reason"], a["balance"]) == (day(1), reason, balance)
    assert a["day"] == day(2)
    if balance < 0:
        assert a["done"]
        order(client, a, "long", 422, terms=TERMS)


def test_missing_revised_and_future_quotes_do_not_rewrite_pnl(client):
    store.save_market(dict(market([7, 8, 9]), asof=day(1)))
    a = order(client, account(client), "long", terms=TERMS)
    assert a["mid"] == 8
    for bad in (market([7]), market([7, 8.5]), {"asof": day(2)}):
        store.save_market(bad)
        updated = client.get(ACCOUNTS + "/1").json()
        assert updated["unavailable"] and updated["curve"] == a["curve"]
        order(client, updated, "close", 422)
    store.save_market(market([7, 8, 8.8]))
    updated = client.get(ACCOUNTS + "/1").json()
    assert not updated["unavailable"] and updated["equity"] == 11000


def test_manual_replay_lag_early_close_flat_and_fixed_snapshot(client):
    store.save_market(market([7] * 22 + [8, 7, 9, 9, 9, 9]))
    a = account(client, kind="manual", hold=2, rounds=20, terms={**TERMS, "stop": 1})
    assert a["config"]["rounds"] == 2 and a["day"] == day(21)
    assert max(d for d, _ in a["trail"]) == a["day"]
    store.save_market(market([6] * 29))
    assert client.get(ACCOUNTS + "/1").json() == a
    order(client, a, "next", 422)
    a = order(client, a, "long")
    r = a["history"][0]
    assert (r["signal"], r["day"], r["price"], r["end"], r["horizon"]) == (
        day(21),
        day(22),
        8,
        day(23),
        day(24),
    )
    assert r["correct"] and r["reason"] == "止损" and r["pnl"] == -1250
    b = order(client, a, "flat")
    assert b["accuracy"] == 100 and b["trades"] == 1 and b["wins"] == 0
    assert b["history"][1]["correct"] is None and b["done"]
    order(client, b, "short", 422)


def test_direction_and_net_pnl_are_different(client):
    store.save_market(market([7] * 23 + [7.001, 7, 7]))
    a = account(client, kind="manual", hold=1, spread=2)
    a = order(client, a, "long")
    assert a["accuracy"] == 100 and a["wins"] == 0 and a["balance"] < 10000
    a = order(client, a, "short")
    assert a["accuracy"] == 50 and a["done"]


def test_rule_uses_only_past_and_excludes_abstention(client):
    store.save_market(market([7] * 22 + [8, 9, 8, 9]))
    a = account(client, kind="rule", hold=1)
    a = order(client, a, "next")
    assert a["history"][0]["action"] == "flat" and a["accuracy"] is None
    a = order(client, a, "next")
    assert a["history"][1]["action"] == "long" and a["accuracy"] == 100


def test_model_future_blindness_bad_reply_and_no_silent_fallback(client, monkeypatch):
    prefix = [7] * 21 + [7.07]
    store.save_market(market(prefix + [8, 9]))
    store.save_market(market(prefix + [6, 5]))
    body = dict(INITIAL, kind="model", hold=1)
    assert client.post(ACCOUNTS, json=body).status_code == 422
    assert client.post(ROOT + "/model", json={"provider": "server"}).status_code == 200
    calls = []

    def fake(conn, messages):
        calls.append(messages)
        if len(calls) == 1:
            return '{"action":"long","reason":"test","leverage":100}'
        return '{"action":"long","reason":"上涨"}'

    monkeypatch.setattr(advisor, "complete", fake)
    a = account(client, kind="model", hold=1)
    order(client, a, "next", 422)
    assert client.get(ACCOUNTS + "/1").json() == a
    b = order(client, a, "next")
    order(client, a, "next", 409)
    c = order(client, account(client, kind="model", hold=1, snapshot=2), "next")
    assert len(calls) == 3 and calls[0] == calls[1] == calls[2]
    assert json.loads(calls[0][1]["content"]) == {
        "returnsPct": [0.0] * 20 + [1.0],
        "hold": 1,
        "terms": paper.Terms().model_dump(),
        "spreadBp": 0,
        "financingAnnual": 0,
        "feePct": 0,
    }
    assert b["accuracy"] == 100 and c["accuracy"] == 0


def test_validation_before_charging(client):
    store.save_market(market([7] * 27))
    a = account(client)
    for terms in (
        {"leverage": 101},
        {"leverage": 1.5},
        {"allocation": 0},
        {"stop": 100},
    ):
        order(client, a, "long", 422, terms=terms)
    client.post(ROOT + "/model", json={"provider": "server"})
    for params in ({"hold": 90}, {"start": day(0)}, {"fee": 6000}, {"rounds": 101}):
        assert (
            client.post(
                ACCOUNTS, json={**INITIAL, "kind": "model", "hold": 1, **params}
            ).status_code
            == 422
        )
    assert len(client.get(ACCOUNTS).json()) == 1


def test_model_settings_keys_user_isolation_and_permissions(client, monkeypatch):
    store.save_market(market([7]))
    scope = sign_in(client, "alice")
    assert client.get(ROOT + "/model").json()["serverModel"] == "local-test"
    key = "sk-test-not-real"
    status = client.post(
        ROOT + "/model", json={"provider": "openai", "key": key, "model": "test"}
    )
    assert status.json()["configured"] and key not in status.text
    assert key not in repr(advisor.connection(scope))
    monkeypatch.setattr(advisor, "complete", lambda *args: "test answer")
    q = dict(**PAIR, prompt="分析", snapshot=1)
    log = client.post(ROOT + "/question", json=q)
    assert log.status_code == 200 and key not in log.text
    account(client)
    sign_in(client, "bob", "user")
    assert client.get(ROOT + "/model").json()["serverModel"] is None
    assert client.post(ROOT + "/model", json={"provider": "server"}).status_code == 403
    assert client.get(ACCOUNTS).json() == client.get(ROOT + "/log").json() == []
    assert client.get(ACCOUNTS + "/1").status_code == 404
    assert (
        client.post(
            ACCOUNTS + "/1", json={"version": 1, "action": "close", "snapshot": 1}
        ).status_code
        == 404
    )
    sign_in(client, "operator", "admin")
    assert client.post(ACCOUNTS, json=INITIAL).status_code == 403
    sign_in(client, "alice")
    assert (
        client.post(ROOT + "/model", json={"provider": "off"}).json()["configured"]
        is False
    )
    assert client.post(ROOT + "/question", json=q).status_code == 422
    assert len(client.get(ROOT + "/log").json()) == 1


def test_evidence_read_only_tool_and_followup(client, monkeypatch):
    store.save_market(market([7] * 30))
    q = dict(
        **PAIR,
        prompt="比较",
        snapshot=1,
        topic="spot",
        tools=True,
        scenario=dict(**PAIR, mode="cash", local_mode="cash", term=5),
    )
    r = client.post(ROOT + "/evidence", json=q)
    # The shared USD/CNY business calendar omits weekends, Jan 1 and Jan 15.
    assert r.json()["当前即期回测"]["有效窗口"] == 17
    invalid = dict(q, scenario=dict(q["scenario"], local_csv="private file"))
    assert client.post(ROOT + "/evidence", json=invalid).status_code == 422
    client.post(ROOT + "/model", json={"provider": "server"})
    calls = []

    def fake(conn, messages, tools=None):
        calls.append(list(messages))
        if tools:
            return {
                "tool_calls": [
                    {
                        "id": "abc",
                        "function": {
                            "name": "compare_term",
                            "arguments": '{"term":10,"spread":0}',
                        },
                    }
                ]
            }
        return "结果"

    monkeypatch.setattr(advisor, "complete", fake)
    r = client.post(ROOT + "/question", json=q).json()
    assert r["evidence"]["追加期限比较"]["有效窗口"] == 13
    assert calls[1][-1]["role"] == "tool"
    reply = dict(q, follow=r["id"], tools=False)
    assert client.post(ROOT + "/question", json=reply).status_code == 200
    assert [v["role"] for v in calls[-1]] == ["system", "user", "assistant", "user"]
    store.save_market(market([7] * 31))
    assert (
        client.post(ROOT + "/question", json=dict(reply, snapshot=2)).status_code == 409
    )
    monkeypatch.setattr(
        advisor,
        "complete",
        lambda *args: {
            "tool_calls": [
                {"id": "a", "function": {"name": "trade", "arguments": "{}"}}
            ]
        },
    )
    assert client.post(ROOT + "/question", json=q).status_code == 422
    assert len(client.get(ROOT + "/log").json()) == 2
    assert client.get(ACCOUNTS).json() == []


def test_adapter_rejects_sensitive_or_invalid_response(monkeypatch):
    conn = advisor.Connection(
        "server", "test", "https://example.com/v1", "secret-sample"
    )
    from contextlib import contextmanager

    for status, content in [
        (401, b"secret-sample"),
        (200, b"{}"),
        (200, b'{"choices":[{"message":{"content":"secret-sample"}}]}'),
    ]:

        @contextmanager
        def respond(method, url, status=status, content=content, **kwargs):
            assert method == "POST" and url.endswith("/v1/chat/completions")
            assert not kwargs["follow_redirects"]
            yield httpx.Response(status, content=content)

        monkeypatch.setattr(httpx, "stream", respond)
        with pytest.raises(ValueError) as e:
            advisor.complete(conn, [])
        assert conn.key not in str(e.value)


def test_personal_daily_partial_sale_and_delete(client):
    store.save_market(market([7]))
    a = order(client, account(client, fee=4), "long", terms=TERMS)
    store.save_market(market([7, 7.7]))
    path = ACCOUNTS + "/1"
    a = client.get(path).json()
    for pct in (0, 101):
        order(client, a, "close", 422, percent=pct)
    a = order(client, a, "close", percent=25)
    assert a["balance"] == 10245
    assert a["equity"] == 10988
    assert a["margin"] == 1500 and a["position"]["notional"] == 7500
    assert a["history"][0]["entryFee"] == 1 and a["position"]["entryFee"] == 3
    assert a["history"][0]["reason"] == "部分平仓"
    assert order(client, a, "close")["balance"] == 10988
    sign_in(client, "other", "user")
    other = account(client, snapshot=2)
    assert client.delete(path + "?version=5").status_code == 404
    sign_in(client)
    assert client.delete(path + "?version=4").status_code == 409
    assert client.delete(path + "?version=5").is_success
    store.save_market(market([7, 7.7, 8]))
    assert client.get(path).status_code == 404 and client.get(ACCOUNTS).json() == []
    sign_in(client, "other", "user")
    assert client.get(ACCOUNTS).json()[0]["id"] == other["id"]
