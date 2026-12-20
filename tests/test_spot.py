import json
from copy import deepcopy
from datetime import UTC, date, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from server import main, onshore, spot, spot_audit, store

TODAY = date(2024, 2, 2)
PUBLIC = Path(__file__).resolve().parents[1] / "client" / "public"


def data(income=0):
    days = list(spot.calendar_days(date(2024, 1, 15), TODAY))
    quotes = {str(d): [7, 7] for d in days if d.weekday() < 5}
    local = {
        "name": "CN",
        "currency": "CNY",
        "kind": "domestic",
        "rows": [{"day": str(d), "income": income} for d in days],
    }
    return {
        "research": {"funds": {"000198": local}},
        "onshore": {"series": {"boc": quotes}},
    }


def run(snapshot, **opts):
    settings = {"source": "boc", "mode": "cash", "term": 1} | opts
    return spot.simulate(spot.Settings(**settings), snapshot, TODAY)


def files():
    return {
        "source": "csv",
        "local": "file",
        "foreign": "file",
        "mode": "fund",
        "term": 1,
        "local_csv": (PUBLIC / "cny-income.csv").read_text(),
        "usd_csv": (PUBLIC / "income.csv").read_text(),
        "quotes": (PUBLIC / "cny-quotes.csv").read_text(),
    }


def test_bank_direction_fees_and_relative_loss():
    snap = data(income=5)
    q = snap["onshore"]["series"]["boc"]
    q["2024-01-15"] = [6.99, 7]
    q["2024-01-16"] = [7.002, 7.02]
    r = run(snap, fee=2, principal=70002, spread=400)["rows"][0]
    assert r["usd"] == 10000 and r["final"] == 70018
    assert r["local"] == 70037 and r["profit"] == 16 and r["delta"] == -19
    assert r["breakeven"] == pytest.approx(7.0039)
    assert r["profit"] == pytest.approx(r["fx"] + r["income"] - r["cost"], abs=0.01)
    assert r["pct"] == pytest.approx(-19 / 70002 * 100)


def test_weekend_accrual_skip_and_entry_bounds():
    cfg = {"start": "2024-01-19", "end": "2024-01-19", "mode": "fixed", "annual": 3.65}
    result = run(data(income=1), **cfg)
    assert result["stats"]["count"] == 1
    row = result["rows"][0]
    assert (row["target"], row["end"], row["days"]) == ("2024-01-20", "2024-01-22", 3)
    assert row["local"] == round(100000 * 1.0001**3, 2)
    assert row["final"] == 100030
    skipped = run(data(), **cfg, roll="skip")["stats"]
    assert skipped["counts"] == {"closed": 1} and skipped["winRate"] is None


def test_reference_spread_and_holidays():
    snap = data()
    snap["onshore"]["series"]["h10"] = {d: 7 for d in snap["onshore"]["series"]["boc"]}
    result = run(snap, source="h10", spread=10)
    assert result["first"] == "2024-01-15" and result["line"][0][0] == "2024-01-16"
    assert result["reference"]
    row = result["rows"][0]
    assert row["entry"] == pytest.approx(7.007)
    assert row["exit"] == pytest.approx(6.993)
    assert row["final"] == round(100000 * 0.999 / 1.001, 2)
    assert (
        run(
            snap,
            source="csv",
            quotes="date,reference\n2024-01-15,7\n2024-01-16,7",
            spread=10,
        )["rows"][0]["final"]
        == row["final"]
    )


def test_missing_prices_are_not_holidays_or_losses():
    snap = data()
    del snap["onshore"]["series"]["boc"]["2024-01-16"]
    result = run(snap)
    assert result["line"][1] == ["2024-01-16", None]
    assert result["stats"]["counts"] == {
        "ok": 12,
        "missingExit": 1,
        "missingEntry": 1,
        "pending": 1,
    }
    assert result["stats"]["ties"] == 12 and result["stats"]["losses"] == 0
    weekly = run(snap, interval="weekly")["rows"]
    assert [r["day"] for r in weekly] == ["2024-01-15", "2024-01-22", "2024-01-29"]
    assert weekly[0]["status"] == "missingExit"
    monthly = run(snap, interval="monthly")["rows"]
    assert [r["day"] for r in monthly] == ["2024-01-15", "2024-02-01"]
    empty = run(snap, term=365)["stats"]
    assert not empty["count"] and empty["mean"] is None and empty["best"] is None


def test_missing_income_only_excludes_windows_that_span_it():
    snap = data()
    del snap["research"]["funds"]["000198"]["rows"][5]  # Saturday
    assert run(snap)["stats"]["counts"] == {"missingLocal": 1, "ok": 13, "pending": 1}
    snap["onshore"]["series"]["000198"] = {"2024-01-20": 0.55}
    assert run(snap)["rows"][4]["delta"] == -5.5


def test_rate_lag_no_lookahead_or_indefinite_forward_fill():
    snap = data()
    snap["research"]["funds"]["VMFXX"] = {
        "kind": "rate",
        "currency": "USD",
        "name": "US",
        "rows": [
            {"day": d, "rate": n}
            for d, n in [
                ("2024-01-13", 3.65),
                ("2024-01-14", 7.30),
                ("2024-01-26", 2.19),
            ]
        ],
    }
    rows = run(snap, mode="fund")["rows"]
    assert rows[0]["delta"] == 10 and rows[1]["delta"] == 20
    assert rows[5]["day"] == "2024-01-22" and rows[5]["status"] == "ok"
    assert rows[6]["status"] == "missingUsd" and rows[10]["status"] == "ok"


def test_etf_needs_both_prices():
    snap = data()
    snap["research"]["funds"]["USD"] = {
        "kind": "etf",
        "currency": "USD",
        "name": "ETF",
        "rows": [
            {"day": "2024-01-15", "index": 100},
            {"day": "2024-01-17", "index": 101},
        ],
    }
    assert run(snap, mode="fund", foreign="USD")["rows"][0]["status"] == "missingUsd"
    assert run(snap, mode="fund", foreign="USD", term=2)["rows"][0]["delta"] == 1000


def test_two_fund_imports_use_income_dates_and_leave_snapshot_intact():
    snapshot = data()
    old = deepcopy(snapshot)
    cfg = files()
    out = run(snapshot, **cfg)
    assert snapshot == old
    assert not out["reference"] and out["stats"]["winRate"] == 50
    row = out["rows"][0]
    assert row["final"] == round(100000 / 7.21 * 1.000112 * 7.22, 2)
    assert row["local"] == 100004.20
    assert (out["stats"]["wins"], out["stats"]["losses"]) == (2, 2)
    main = next(t for t in out["terms"] if t["term"] == 1)
    assert main["mean"] == out["stats"]["mean"]
    assert sum(x["n"] for x in main["bins"] if x) == 4
    with pytest.raises(ValueError, match="CNY"):
        run({}, **(cfg | {"local_csv": cfg["usd_csv"]}))
    with pytest.raises(ValueError, match="USD"):
        run({}, **(cfg | {"usd_csv": cfg["local_csv"]}))


@pytest.mark.parametrize(
    "row",
    [
        "2024-01-15,7,7",
        "2024-01-16,7.5,7",
        "2024-01-16,nan,7",
        "2024-02-06,7,7",
        "2024-01-16,700,701",
        "2024-01-16,6,7",
    ],
)
def test_bad_price_file(row):
    with pytest.raises(ValueError):
        spot.imported_prices("date,bid,ask\n2024-01-15,7,7\n" + row, TODAY)


@pytest.mark.parametrize(
    "params",
    [
        {"term": 0},
        {"term": 1.5},
        {"term": 3651},
        {"spread": -1},
        {"start": "2024-01-20", "end": "2024-01-15"},
        {"principal": 10, "fee": 6},
        {"source": "spot"},
        {"local": "missing"},
    ],
)
def test_invalid_request(params):
    with pytest.raises(ValueError):
        run(data(), **params)


def test_no_offshore_fallback():
    with pytest.raises(ValueError, match="在岸报价不足"):
        run({"research": {"spot": {"2024-01-15": 7, "2024-01-16": 7.2}}})


def test_fed_filter_duplicates_and_weekends():
    days = spot.calendar_days(date(2019, 1, 1), date(2025, 1, 1))
    rows = [f"{d},China,7" for d in days if d.weekday() < 5]
    raw = (
        "Date,Country,Exchange rate\n2024-01-01,Japan,150\n2024-01-06,China,\n"
        + "\n".join(rows)
    )
    parsed = onshore.h10(raw.encode(), date(2025, 1, 1))
    assert min(parsed) == "2020-01-01" and len(parsed) > 1200
    for d in ("2024-01-01", "2024-01-06"):
        with pytest.raises(ValueError):
            onshore.h10((raw + f"\n{d},China,7").encode(), date(2025, 1, 1))


def test_bank_quote_units_cache_and_rollback(monkeypatch):
    def page(day):
        cells = ["美元", "705", "699", "709", "715", "700", day, "12:00"]
        return ("<tr>" + "".join(f"<td>{s}</td>" for s in cells) + "</tr>").encode()

    def fetch(key, *args):
        return (
            (page("2024.02.02"), "new", "") if key == "boc" else (b"", None, "offline")
        )

    old = {"series": {"boc": onshore.boc(page("2024/02/01"), TODAY)}}
    monkeypatch.setattr(onshore, "fetch_source", fetch)
    good = onshore.refresh(old, {}, TODAY)
    assert good["series"]["boc"] == {
        "2024-02-01": [7.05, 7.09],
        "2024-02-02": [7.05, 7.09],
    }
    monkeypatch.setattr(
        onshore, "fetch_source", lambda *args: (page("2024.01.30"), "bad", "")
    )
    after = onshore.refresh(good, {}, TODAY)
    assert after["series"]["boc"] == good["series"]["boc"]
    assert (
        after["reports"]["boc"]["state"] == "缓存"
        and after["reports"]["boc"]["sha256"] == "new"
    )


def test_long_history_checks_code_china_date_and_conflicts(monkeypatch):
    rows = [
        [
            int(
                (datetime(2023, 7, 31, 16, tzinfo=UTC) + i * spot.ONE).timestamp()
                * 1000
            ),
            0.4,
        ]
        for i in range(180)
    ]
    source = (
        'var fS_code="000198"; var Data_millionCopiesIncome=' + json.dumps(rows) + ";"
    ).encode()
    assert min(onshore.history(source, "000198", TODAY)) == "2023-08-01"
    with pytest.raises(ValueError):
        onshore.history(source, "000009", TODAY)
    monkeypatch.setattr(onshore, "fetch_source", lambda *a: (source, "hash", ""))
    funds = {"000198": {"rows": [{"day": "2024-01-18", "income": 0.5}]}}
    result = onshore.refresh(None, funds, TODAY)
    assert not result["series"]["000198"]
    assert "冲突" in result["reports"]["000198"]["error"]


def test_api_is_snapshot_scoped_and_read_only(tmp_path, monkeypatch):
    monkeypatch.setattr(
        store, "engine", create_engine("sqlite:///" + str(tmp_path / "spot.db"))
    )
    monkeypatch.setattr(
        main, "users", {"local": {"password": "fixture", "server_ai": True}}
    )
    with TestClient(main.app) as client:
        client.auth = ("local", "fixture")
        store.save_market({"asof": "2024-01-17"})
        store.save_market({"asof": "2024-01-22"})
        path = "/api/spot?snapshot="
        assert client.post(path + "2", json=files()).status_code == 403
        client.headers["X-Bond-Desk"] = "1"
        assert client.post(path + "1", json=files()).status_code == 422
        assert client.post(path + "2", json=files()).json()["stats"]["count"] == 4
        assert client.post(path + "3", json=files()).status_code == 404
        assert "onshore" not in store.market() and len(store.versions()) == 2


def test_audit_handles_insufficient_history_and_mismatched_reference(monkeypatch):
    with pytest.raises(ValueError, match="缺少"):
        spot_audit.check(data())
    monkeypatch.setattr(
        spot_audit,
        "fetch_source",
        lambda *_: (b'{"date":"2024-01-16","usd":{"cny":7}}', None, ""),
    )
    with pytest.raises(ValueError, match="未取得"):
        spot_audit.compare({"2024-01-15": 7}, 1)


def test_audit_recomputes_both_legs_to_cents(monkeypatch):
    days = list(spot.calendar_days(date(2023, 12, 1), TODAY))
    snap = {
        "asof": str(TODAY),
        "research": {
            "funds": {
                "VMFXX": {
                    "name": "US",
                    "kind": "rate",
                    "currency": "USD",
                    "rows": [{"day": str(d), "rate": 3.1} for d in days],
                }
            }
        },
        "onshore": {
            "series": {
                "000198": {str(d): 0.32 for d in days},
                "h10": {str(d): 7 for d in days},
            }
        },
    }
    assert len(spot_audit.check(snap)) > 30
    result = spot.simulate(spot.Settings(), snap, TODAY)
    result["rows"][0]["local"] += 0.01
    monkeypatch.setattr(spot, "simulate", lambda *_: result)
    with pytest.raises(ValueError, match="无法对账"):
        spot_audit.check(snap)


def test_fund_lines_use_observation_dates_and_backtest_accrual_separately():
    snap = data(income=1)
    product = snap["research"]["funds"]["000198"]
    for row in product["rows"]:
        row["rate"] = 3.71
    snap["onshore"]["series"]["000198"] = {"2024-01-14": 1}
    snap["research"]["funds"]["VMFXX"] = {
        "kind": "rate",
        "currency": "USD",
        "name": "USD",
        "rows": [
            {"day": "2024-01-13", "rate": 3.65},
            {"day": "2024-01-15", "rate": 7.3},
            {"day": "2024-01-17", "rate": 4.5},
            {"day": "2024-02-02", "rate": 4.5},
        ],
    }
    result = run(snap, mode="fund")
    curves = result["fundLines"]
    assert len(curves["annual"]) == len(curves["cumulative"]) == len(result["line"])
    assert curves["base"] == result["line"][0][0] == "2024-01-15"
    assert curves["annual"][:3] == [[3.71, 7.3], [3.71, None], [3.71, 4.5]]
    assert curves["cumulative"][0] == [0, 0]
    assert curves["cumulative"][1] == pytest.approx(
        [0.01, 0.01]
    )  # lagged 3.65%, not the same day's 7.30%
    assert curves["cumulative"][-1][1] is None
    # Changing entry filters and transaction costs should not change the native currency lines.
    alt = run(snap, mode="fund", start="2024-01-25", interval="weekly", term=7, fee=20)
    assert alt["fundLines"] == curves


def test_fund_lines_uploaded_income_and_gaps():
    result = run({}, **files())
    curves = result["fundLines"]
    assert curves["annual"] is None
    assert curves["cumulative"][1] == pytest.approx([0.0042, 0.0112])
    snap = data(income=1)
    del snap["research"]["funds"]["000198"]["rows"][5]
    curves = run(snap)["fundLines"]
    assert curves["cumulative"][4][0] is not None
    assert curves["cumulative"][5] == [None, 0]
    assert curves["cumulative"][-1] == [None, 0]


def test_fund_lines_fixed_rate_and_cash():
    snap = data()
    for row in snap["research"]["funds"]["000198"]["rows"]:
        row["rate"] = 0.8
    assert run(snap)["fundLines"]["annual"][0] == [0.8, 0]
    curves = run(snap, mode="fixed", annual=3.65)["fundLines"]
    assert curves["annual"][0] == [0.8, 3.65]
    assert curves["cumulative"][5] == pytest.approx([0, 0.07])
