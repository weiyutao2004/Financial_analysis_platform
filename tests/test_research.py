import json
from copy import deepcopy
from datetime import date, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from server import backtest, main, research, store

PUBLIC = Path(__file__).resolve().parents[1] / "client" / "public"
TODAY = date(2024, 1, 22)
EMPTY = {"funds": {}, "contracts": {}}


def settings(**overrides):
    return backtest.Settings(
        **(
            {
                "income": (PUBLIC / "income.csv").read_text(),
                "quotes": (PUBLIC / "quotes.csv").read_text(),
                "contract": "FILE-CUS-202404",
                "fund": "FILE-EXAMPLE",
                "start": "2024-01-15",
                "end": "2024-01-19",
                "usd": 200000,
                "funding": 2.2,
                "fee": 30,
                "slip": 2,
                "margin": 30000,
                "reserve": 60000,
                "trigger": -320,
                "delay": 2,
            }
            | overrides
        )
    )


def test_book_side_income_publication_and_independent_pnl():
    cfg = settings()
    result = backtest.simulate(cfg, EMPTY, TODAY)
    none, half, full, delay, trigger = result["strategies"]
    assert [r["pending"] for r in result["ledger"]] == [0, 1, 1, 1, 0]
    assert result["ledger"][1]["usd"] == 200000
    assert result["ledger"][2]["usd"] == pytest.approx(200000 * 1.000112)
    assert delay["entry"] == "2024-01-17"
    assert trigger["entry"] == "2024-01-16"
    assert full["records"][0]["fill"] == pytest.approx(7.1698)
    assert full["records"][-1]["fill"] == pytest.approx(7.1654)
    assert full["futures"] == pytest.approx(880)
    assert full["fees"] == 120
    assert half["lots"] == 1
    assert half["futures"] == pytest.approx(440)
    assert full["topup"] == pytest.approx(920)
    assert full["drawdown"] > 0
    assert result["principal"] == pytest.approx(7.2002 * 200000)
    payout = 200000 * 1.000112 * 1.000113 * 1.000114 * 1.000115
    expected = payout * 7.1948 - 7.2002 * 200000 * (1 + 0.022 * 4 / 365)
    assert none["pnl"] == pytest.approx(expected)
    assert full["pnl"] == pytest.approx(expected + 880 - 120)
    assert sum(tr["change"] for tr in full["records"]) == pytest.approx(880)


def test_no_lookahead_for_future_prices_or_late_income():
    cfg = settings()
    original = backtest.simulate(cfg, EMPTY, TODAY)
    altered = settings(
        income=cfg.income.replace(",1.13,", ",8.13,").replace(",1.15,", ",9.15,"),
        quotes=cfg.quotes.replace("7.1680", "7.1610").replace("7.1652", "7.1852"),
    )
    later = backtest.simulate(altered, EMPTY, TODAY)
    assert original["ledger"][:3] == later["ledger"][:3]
    for a, b in zip(original["strategies"], later["strategies"], strict=True):
        assert a["records"][:3] == b["records"][:3]
        assert a["pnl"] != b["pnl"]


def test_reference_and_rate_lag():
    data = backtest.imports(settings(), TODAY)
    rates = [{"day": f"2024-01-{i:02d}", "rate": float(i)} for i in range(11, 20)]
    data["funds"]["VMFXX"] = research.fund("vm", "USD", "rate", rates, TODAY)
    for row in data["contracts"]["FILE-CUS-202404"]:
        for k in ("bid", "ask", "spotBid", "spotAsk"):
            del row[k]
    cfg = settings(fund="VMFXX", income="", quotes="", delay=90)
    r = backtest.simulate(cfg, data, TODAY)
    assert r["quoteKind"] == "reference"
    assert r["ledger"][1]["rate"] == 13
    assert r["ledger"][-1]["known"] == "2024-01-16"
    assert r["strategies"][3]["lots"] == 0
    data["funds"]["VMFXX"]["rows"][-1]["rate"] = 0.1
    assert backtest.simulate(cfg, data, TODAY) == r
    data["funds"]["VMFXX"]["rows"] = rates[-2:]
    with pytest.raises(ValueError, match="七日年化"):
        backtest.simulate(cfg, data, TODAY)


def test_liquidity_and_lot_rounding():
    cfg = settings()
    op = settings(quotes=cfg.quotes.replace(",5,5", ",1,5").replace(",2,3", ",2,1"))
    none, half, full, *_ = backtest.simulate(op, EMPTY, TODAY)["strategies"]
    assert not none["lots"] and half["lots"] == 1
    assert full["records"][0]["action"] == "买盘不足"
    assert full["records"][1]["action"] == "卖出开仓"
    assert "平仓" in full["error"] and "pnl" not in full
    result = backtest.simulate(settings(usd=99999), EMPTY, TODAY)
    assert all(s["lots"] == 0 for s in result["strategies"])


@pytest.mark.parametrize(
    ("field", "old", "new"),
    [
        ("quotes", "7.1998", "7.2050"),
        ("quotes", "7.1700", "nan"),
        ("quotes", "2024-01-16", "2024-01-15"),
        ("quotes", "2024-04-12", "2024-01-16"),
        ("quotes", "CUS-202404", "CONTINUOUS"),
        ("income", "2024-01-19", "2024-02-10"),
        ("income", "2024-01-17,EXAMPLE", "2024-01-18,EXAMPLE"),
        ("income", "1.12,2024-01-17", "1.12,2024-01-10"),
        ("income", "USD", "CNY"),
        ("income", "1.15", "inf"),
    ],
)
def test_bad_import(field, old, new):
    cfg = settings(**{field: getattr(settings(), field).replace(old, new)})
    with pytest.raises(ValueError):
        backtest.simulate(cfg, EMPTY, TODAY)


def test_gap_and_expired_contract():
    data = backtest.imports(settings(), TODAY)
    rows = data["contracts"]["FILE-CUS-202404"]
    rows[-1]["day"] = "2024-01-28"
    with pytest.raises(ValueError, match="缺口"):
        backtest.simulate(settings(quotes="", end="2024-01-28"), data, TODAY)
    with pytest.raises(ValueError, match="最后交易日"):
        backtest.imports(
            settings(
                quotes=settings()
                .quotes.replace("202404", "202401")
                .replace("2024-04-12", "2024-01-19")
            ),
            TODAY,
        )


def test_archive_contract_separation_sampling_and_inversion():
    futures = "DATETIME,PRICE,PRICE_CONTRACT,FORWARD,FORWARD_CONTRACT\n"
    spot = "DATETIME,PRICE\n"
    for i in range(15, 20):
        t = f"2024-01-{i}"
        futures += f"{t} 09:00:00,6.96,20240200,6.91,20240300\n{t} 23:00:00,7,20240200,6.95,20240300\n"
        spot += f"{t} 23:00:00,{1 / 7.1}\n"
    data, _ = research.parse_archive(futures.encode(), spot.encode(), TODAY)
    assert set(data) == {"SGX-202402", "SGX-202403"}
    assert data["SGX-202402"][0]["spot"] == pytest.approx(7.1)
    assert data["SGX-202403"][2]["low"] == 6.91
    assert data["SGX-202403"][2]["mark"] == 6.95
    assert len(data["SGX-202403"]) == 5
    with pytest.raises(ValueError, match="汇率重复"):
        research.parse_archive(
            futures.encode(), (spot + spot.splitlines()[-1]).encode(), TODAY
        )


def test_domestic_and_etf():
    days = [(TODAY - timedelta(days=i)).isoformat() for i in range(9)]
    data = [
        {"FSRQ": d, "DWJZ": "0.2", "LJJZ": "0.733", "SGZT": "申购", "SHZT": "赎回"}
        for d in days
    ]
    payload = {"Data": {"LSJZList": data}}
    parsed = research.parse_funds("000198", json.dumps(payload), TODAY)["000198"]
    assert parsed["check"]["windows"] == 3
    data[0]["LJJZ"] = "7.33"
    with pytest.raises(ValueError, match="复算"):
        research.parse_funds("000198", json.dumps(payload), TODAY)
    etf = {
        "meta": {"symbol": "9096.HK", "currency": "USD"},
        "timestamp": [1705363200, 1705449600],
        "indicators": {
            "adjclose": [{"adjclose": [100, 101]}],
            "quote": [{"volume": [10, 20]}],
        },
    }
    p = research.parse_funds(
        "9096.HK", json.dumps({"chart": {"result": [etf]}}), TODAY
    )["9096.HK"]
    path = backtest.fund_path(p, [date(2024, 1, 16), date(2024, 1, 17)])
    assert path[-1]["factor"] == 1.01
    etf["meta"]["currency"] = "HKD"
    with pytest.raises(ValueError, match="币种"):
        research.parse_funds("9096.HK", json.dumps({"chart": {"result": [etf]}}), TODAY)


def test_outage_preserves_old_snapshot(monkeypatch):
    old = backtest.imports(settings(), TODAY)
    old["reports"] = {"sgx": {"count": 5, "last": "2024-01-19", "sha256": "old"}}
    before = deepcopy(old)
    monkeypatch.setattr(research, "fetch_source", lambda k: (b"", None, "offline"))
    after = research.refresh_research(old, TODAY)
    assert before == old
    assert after["contracts"] == old["contracts"]
    assert after["reports"]["sgx"]["state"] == "缓存"
    assert after["reports"]["sgx"]["sha256"] == "old"


def test_api_no_market_mutations(tmp_path, monkeypatch):
    monkeypatch.setattr(
        store, "engine", create_engine("sqlite:///" + str(tmp_path / "data.db"))
    )
    monkeypatch.setattr(
        main, "users", {"local": {"password": "fixture", "server_ai": True}}
    )
    with TestClient(main.app) as client:
        client.auth = ("local", "fixture")
        cfg = settings().model_dump(mode="json")
        store.save_market({"asof": "2024-01-22"})
        path = "/api/backtest?snapshot=1"
        assert client.post(path, json=cfg).status_code == 403
        client.headers["X-Bond-Desk"] = "1"
        assert client.post(path, json=cfg).json()["quoteKind"] == "book"
        assert client.post(path, json=cfg | {"delay": -1}).status_code == 422
        assert client.post(path, json=cfg | {"fund": "unknown"}).status_code == 422
        assert (
            client.post("/api/research/import", json={"quotes": "abc"}).status_code
            == 422
        )
        assert len(store.versions()) == 1 and "research" not in store.market()


def test_preserve_alternate_fund_history_by_vendor(monkeypatch):
    def fetch(k):
        return (b"x", k, "") if k in {"cny", "000198"} else (b"", None, "offline")

    def parse(k, *_):
        return {
            "000198": {
                "rows": [{"day": "2024-01-15", "income": 1 if k == "cny" else 2}]
            }
        }

    monkeypatch.setattr(research, "fetch_source", fetch)
    monkeypatch.setattr(research, "parse_funds", parse)
    snap = research.refresh_research(None, TODAY)
    assert snap["funds"]["000198"]["source"] == "000198"
    assert snap["alternateFunds"]["cny"]["000198"]["rows"][0]["income"] == 1
    before = deepcopy(snap)
    monkeypatch.setattr(research, "fetch_source", lambda k: (b"", None, "offline"))
    cached = research.refresh_research(snap, TODAY)
    assert cached["alternateFunds"] == snap["alternateFunds"] and snap == before
    assert cached["reports"]["cny"]["state"] == "缓存"
    assert cached["funds"]["000198"]["rows"][0]["income"] == 2
