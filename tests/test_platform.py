from datetime import date
from io import BytesIO

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook
from sqlalchemy import create_engine

from server import main, market, store
from server.analytics import Bond, Carry, analyze, carry, model_bonds, price


def bond(**fields):
    return Bond(
        **(
            {
                "code": "国债",
                "coupon": 3,
                "frequency": 2,
                "market": "cn",
                "settle": "2025-12-31",
                "maturity": "2030-12-31",
                "ytm": 3,
                "face": 1e6,
            }
            | fields
        )
    )


def test_par_and_reverse():
    q = price(bond())
    assert q["dirty"] == pytest.approx(100, abs=1e-8)
    assert q["cashflows"]["2030-12-31"] == pytest.approx(101.5)
    assert len(q["cashflows"]) == 10
    assert price(bond(clean=q["clean"], ytm=None))["ytm"] == pytest.approx(3)
    assert q["dv01"] == pytest.approx(1e6 * q["duration"] * 0.0001, rel=1e-6)


def test_coupon_and_maturity():
    assert price(bond(settle="2026-06-30"))["accrued"] == pytest.approx(0)
    q = price(bond(settle="2026-03-31"))
    assert q["accrued"] == pytest.approx(1.5 * 90 / 181)
    assert q["dirty"] == pytest.approx(q["clean"] + q["accrued"])
    with pytest.raises(ValueError):
        bond(settle="2030-12-31")


def test_risk_by_currency():
    result = analyze([bond(), bond(code="US", market="us")], 20)
    assert set(result["totals"]) == {"USD", "CNY"}
    for group in result["totals"].values():
        assert group["pnl"] < 0
        assert group["marketValue"] == pytest.approx(1e6)
        assert group["cashflows"]["2030-12-31"] == pytest.approx(1015000)


def test_all_model_bonds():
    series = {
        k: {"2026-12-17": [1.1, 1.2, 1.3, 1.4, 1.6, 1.7, 2, 2.2]}
        for k in ("cn", "cdb", "us")
    }
    instruments = model_bonds({"series": series})
    assert len(instruments) == 24
    for item in instruments:
        q = price(item)
        y = price(item.model_copy(update={"clean": q["clean"], "ytm": None}))["ytm"]
        assert abs(y - item.ytm) < 1e-7


def test_carry():
    c = Carry(
        spot=7.2, forward=7.158, asset=1.1, funding=0.5, cost=10, move=-2, principal=1e6
    )
    r = carry(
        c,
        {
            "2026-01-30": [7.2],
            "2026-02-27": [7.1],
            "2026-03-31": [7],
            "2026-04-30": [7.056],
        },
    )
    assert r["profit"] == pytest.approx(-15220)
    assert r["breakeven"] == pytest.approx(7.16439169)
    assert r["periods"][0]["returns"] == pytest.approx([-1.522, -0.805875, -0.08975])
    assert all(s["returns"][2] == pytest.approx(-0.08975) for s in r["scenarios"])
    assert carry(c.model_copy(update={"move": r["buffer"]}), {})[
        "profit"
    ] == pytest.approx(0, abs=1e-7)


@pytest.mark.parametrize(
    "rows",
    [
        [("2026-01-01", [6.8]), ("2026-01-01", [6.8])],
        [("2026-01-02", [6.8])],
        [("2026-01-01", [None])],
        [("2026-01-01", [float("nan")])],
        [("2026-01-01", [0.15])],
        [],
    ],
)
def test_bad_data(rows):
    with pytest.raises(ValueError):
        market.validate("fx", rows, date(2026, 1, 1))


def test_feed_failure_keeps_cache(monkeypatch):
    monkeypatch.setattr(market, "fetch", lambda key, today: ({}, {"error": "断网"}))
    monkeypatch.setattr(market, "fx_history", lambda today, rows: rows)
    old = {"series": {"fx": {"2020-01-01": [7.1]}}}
    value = market.refresh(old)
    assert value["series"]["fx"] == old["series"]["fx"]
    assert value["reports"]["fx"]["state"] == "缓存"
    assert value["reports"]["fx"]["stale"]
    assert value["reports"]["cn"]["state"] == "不可用"


def test_fx_history_rolls_and_keeps_gaps(monkeypatch):
    monkeypatch.setattr(
        market,
        "fetch",
        lambda key, today, d: (
            ({d.isoformat(): [7.0]}, {}) if d.month != 2 else ({}, {})
        ),
    )
    history = market.fx_history(date(2026, 4, 2), {"2000-01-01": [7.1]})
    assert len(history) == 23
    assert min(history) == "2024-03-29" and max(history) == "2026-03-31"
    assert not any(d.startswith("2026-02") for d in history)


def test_official_formats():
    xml = (
        "<root><properties><NEW_DATE>2026-12-10T00:00:00</NEW_DATE>"
        + "".join(f"<BC_{t}YEAR>4.1</BC_{t}YEAR>" for t in market.TENORS)
        + "</properties></root>"
    )
    assert market.parse("treasury", xml.encode()) == [("2026-12-10", [4.1] * 8)]
    raw = (
        "<table><tr><td>中债国债收益率曲线</td><td>2026-12-16</td>"
        + "".join(f"<td>{t}</td>" for t in [0.25, 0.5, 1, 3, 5, 7, 10, 30])
        + "</tr></table>"
    )
    assert market.parse("china", raw.encode()) == [("2026-12-16", [1, 3, 5, 7, 10, 30])]


@pytest.fixture
def client(tmp_path, monkeypatch):
    db = create_engine("sqlite:///" + str(tmp_path / "test.db"))
    monkeypatch.setattr(store, "engine", db)
    monkeypatch.setattr(
        main, "users", {"local": {"password": "fixture", "server_ai": True}}
    )
    with TestClient(main.app, headers={"X-Bond-Desk": "1"}) as client:
        client.auth = ("local", "fixture")
        yield client


def test_portfolio_versions_and_access(client, monkeypatch):
    import secrets

    token = secrets.token_hex()
    monkeypatch.setattr(
        main,
        "users",
        {"a": {"password": token}, "b": {"password": token, "readonly": True}},
    )
    payload = {"version": 0, "bonds": [bond().model_dump(mode="json")]}
    assert client.get("/api/book").status_code == 401
    assert client.put("/api/book", json=payload, auth=("a", token)).status_code == 200
    assert client.put("/api/book", json=payload, auth=("a", token)).status_code == 409
    assert client.put("/api/book", json=payload, auth=("b", token)).status_code == 403
    assert not client.get("/api/book", auth=("b", token)).json()["bonds"]
    assert client.get("/api/book", auth=("a", token)).json()["version"] == 1


def test_import(client):
    wb = Workbook()
    values = bond().model_dump()
    wb.active.append(list(values))
    wb.active.append(list(values.values()))
    out = BytesIO()
    wb.save(out)
    result = client.post("/api/import", content=out.getvalue())
    assert result.status_code == 200 and result.json()["bonds"][0]["ytm"] == 3
    assert not client.get("/api/book").json()["bonds"]
    bad = b"code,code\nb,b\n"
    assert client.post("/api/import", content=bad).status_code == 422


def test_snapshot_isolation(client):
    s = {"asof": "2026-12-17", "series": {"cn": {}, "us": {}, "cdb": {}}}
    first = store.save_market(s)
    store.save_market(dict(s, asof="2026-12-18"))
    assert store.market()["asof"] == "2026-12-18"
    assert (
        client.get("/api/market?snapshot=" + str(first["id"])).json()["asof"]
        == "2026-12-17"
    )


def test_offshore_recent_marks_fill_only_missing_dates(monkeypatch):
    requested = []

    def fetch(key, today, day):
        requested.append(str(day))
        return ({str(day): [7.01]} if day.day != 3 else {}), {}

    monkeypatch.setattr(market, "fetch", fetch)
    old = {"2026-04-05": [7.05], "2026-04-02": [7.02]}
    result = market.recent_fx(date(2026, 4, 6), old, days=4)
    assert sorted(requested) == ["2026-04-03", "2026-04-04"]
    assert result == {**old, "2026-04-04": [7.01]}
    assert len(old) == 2
