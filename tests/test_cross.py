import json
from datetime import date, timedelta
from itertools import permutations

import pytest

from server import credit, onshore, spot

TODAY = date(2024, 2, 5)
MONDAY = date(2024, 1, 22)


def market():
    return {
        "onshore": {
            "series": {
                "EUR": {"2024-01-19": 0.8, "2024-01-22": 0.9, "2024-01-23": 0.9},
                "JPY": {"2024-01-19": 150, "2024-01-22": 160, "2024-01-23": 160},
            }
        }
    }


def run(data=None, **kwargs):
    params = {
        "origin": "USD",
        "target": "EUR",
        "local_mode": "cash",
        "mode": "cash",
        "spread": 0,
        "term": 1,
    }
    return spot.simulate(
        spot.Settings(**(params | kwargs)), market() if data is None else data, TODAY
    )


def test_fx_directions_on_same_date():
    sample = market()
    row = run()["rows"][0]
    assert row["acquired"] == 80000 and row["entry"] == 1.25
    assert row["days"] == 3 and row["exit"] == pytest.approx(1 / 0.9)
    assert row["delta"] == -11111.11
    reverse = run(origin="EUR", target="USD")["rows"][0]
    assert reverse["entry"] == 0.8 and reverse["delta"] == 12500
    del sample["onshore"]["series"]["JPY"]["2024-01-22"]
    cross = run(sample, origin="EUR", target="JPY")
    assert cross["rows"][0]["status"] == "missingExit"
    assert cross["rows"][1]["status"] == "missingEntry"
    assert cross["line"][0][1] == pytest.approx(0.8 / 150)


def test_all_pairs_are_reciprocal():
    series = {
        "h10": {str(MONDAY): 7},
        **{
            c: {str(MONDAY): n + 0.8}
            for n, c in enumerate(onshore.COUNTRIES)
            if c != "CNY"
        },
    }
    count = 0
    for a, b in permutations(onshore.CURRENCIES, 2):
        f = onshore.exchange_rates(series, a, b)[str(MONDAY)]
        g = onshore.exchange_rates(series, b, a)[str(MONDAY)]
        assert f * g == pytest.approx(1)
        count += 1
    assert count == 156


def test_loan_allocation_and_fees():
    out = run(
        funding="loan",
        local_mode="fund",
        local="inapplicable",
        borrow_annual=3.65,
        allocation=25,
        fee=3,
        spread=10,
        mode="fixed",
        annual=7.3,
    )
    row = out["rows"][0]
    assert out["invested"] == 25000 and out["localKind"] == "loan"
    assert row["local"] == 25007.5
    assert row["matured"] == pytest.approx(24997 * 0.8 / 1.001 * 1.0006)
    assert row["final"] == round(24997 * 0.8 / 1.001 * 1.0006 / 0.9 * 0.999 - 3, 2)
    assert row["delta"] == round(row["final"] - 25007.5, 2)
    assert row["breakeven"] == pytest.approx(25010.5 / row["matured"])
    assert out["fundLines"]["annual"][0] == [3.65, 7.3]


def test_dual_funds_nav_and_income():
    nav = "date,fund,currency,total_return\n2024-01-19,EU,EUR,100\n2024-01-22,EU,EUR,100.03"
    income = "date,fund,currency,per10k,published\n" + "\n".join(
        f"2024-01-{d},US,USD,1,2024-01-{d}" for d in range(19, 23)
    )
    out = run(
        local_mode="fund",
        mode="fund",
        local="file",
        foreign="file",
        local_csv=income,
        target_csv=nav,
    )
    row = out["rows"][0]
    assert out["kind"] == "nav" and out["localKind"] == "income"
    assert row["local"] == round(1e5 * 1.0001**3, 2)
    assert row["final"] == round(80000 * 1.0003 / 0.9, 2)
    assert out["fundLines"]["cumulative"][-1][1] == pytest.approx(0.03)
    assert out["fundLines"]["annual"] is None
    with pytest.raises(ValueError, match="EUR"):
        run(mode="fund", foreign="file", target_csv=income)
    with pytest.raises(ValueError, match="重复"):
        run(mode="fund", foreign="file", target_csv=nav.replace("22", "19"))
    with pytest.raises(ValueError, match="越界"):
        run(mode="fund", foreign="file", target_csv=nav.replace("100.03", "nan"))


def test_local_usd_rate_also_lagged():
    snap = market()
    snap["research"] = {
        "funds": {
            "VMFXX": {
                "name": "VMFXX",
                "kind": "rate",
                "currency": "USD",
                "rows": [
                    {"day": "2024-01-17", "rate": 3.65},
                    {"day": "2024-01-22", "rate": 7.3},
                ],
            }
        }
    }
    row = run(snap, local_mode="fund", local="VMFXX", start=MONDAY)["rows"][0]
    assert row["local"] == 100010 and row["delta"] == -10


def test_euro_holiday_and_no_late_fill():
    dates = ["2024-03-28", "2024-03-29", "2024-04-01", "2024-04-02"]
    snap = {"onshore": {"series": {"EUR": dict.fromkeys(dates, 0.9)}}}
    cfg = spot.Settings(
        origin="USD", target="EUR", mode="cash", local_mode="cash", term=1
    )
    row = spot.simulate(cfg, snap, date(2024, 4, 3))["rows"][0]
    assert row["end"] == "2024-04-02" and row["days"] == 5


@pytest.mark.parametrize(
    "patch",
    [
        {"origin": "EUR"},
        {"target": "CNH"},
        {"target": "XXX"},
        {"allocation": 0},
        {"allocation": 101},
        {"funding": "leveraged"},
        {"source": "boc"},
        {"principal": 10, "allocation": 50, "fee": 3},
        {"borrow_annual": float("inf")},
        {"usd_csv": "invalid"},
    ],
)
def test_reject_bad_positions(patch):
    with pytest.raises(ValueError):
        run(**patch)


def test_correct_csv_quote_side_and_fees():
    out = run(
        source="csv",
        quotes="date,bid,ask\n2024-01-19,1.1,1.2\n2024-01-22,1.21,1.22",
        spread=400,
    )
    row = out["rows"][0]
    assert not out["reference"] and row["entry"] == 1.2 and row["exit"] == 1.21
    assert row["delta"] == 833.33


def batch(key="AAA"):
    code, curve = credit.CURVES[key]
    return {
        "meta": {"ycDefId": curve, "dataset": code + "_ytm", "rateType": "ytm"},
        "terms": ["10Y", "1Y", "3Y", "5Y", "7Y"],
        "dates": [str(TODAY - timedelta(days=i)) for i in range(250)],
        "rows": [[3, 1, 1.5, 2, 2.5] for i in range(250)],
    }


def test_credit_dates_terms_and_metadata():
    valid = batch()
    assert credit.parse(json.dumps(valid), "AAA", TODAY)[str(TODAY)] == [
        1,
        1.5,
        2,
        2.5,
        3,
    ]
    with pytest.raises(ValueError):
        credit.parse(json.dumps(valid), "AA", TODAY)
    for bad in [
        {"dates": [str(TODAY)] * 250},
        {"dates": [str(TODAY + timedelta(days=1))] + valid["dates"][1:]},
        {"rows": [[1, 2, 3, 4, None]] * 250},
        {"rows": valid["rows"][:-1]},
        {"terms": ["1Y"] * 5},
    ]:
        with pytest.raises(ValueError):
            credit.parse(json.dumps(valid | bad), "AAA", TODAY)


def test_cache_credit_rollback_and_missing_source(monkeypatch):
    monkeypatch.setattr(
        credit, "fetch_source", lambda key, *_: (json.dumps(batch(key)), "digest", "")
    )
    good = credit.refresh(None, TODAY)
    assert good["reports"]["AAA"]["count"] == 250
    monkeypatch.setattr(credit, "fetch_source", lambda *_: (b"", None, "offline"))
    cached = credit.refresh(good, TODAY)
    assert (
        cached["series"] == good["series"]
        and cached["reports"]["AA"]["state"] == "缓存"
    )
    assert cached["reports"]["AA"]["sha256"] == "digest"
    assert credit.refresh(None, TODAY)["reports"]["A"]["state"] == "不可用"


def test_h10_download_once_and_keep_valid_legs(monkeypatch):
    calls = []

    def fetch(key, *_):
        if key != "h10":
            return b"", None, "offline"
        calls.append(key)
        return b"Date,Country,Exchange rate\n2024-01-19,Euro,0.9\n", "sha", ""

    monkeypatch.setattr(onshore, "fetch_source", fetch)
    old = {"series": {"EUR": {"2024-01-18": 0.87}}}
    got = onshore.refresh(old, {}, TODAY)
    assert calls == ["h10"]
    assert (
        got["reports"]["EUR"]["state"] == "缓存"
        and got["series"]["EUR"] == old["series"]["EUR"]
    )
    assert got["reports"]["JPY"]["state"] == "不可用"


def test_server_fund_library_keeps_currencies_distinct_and_reports_bad_files(tmp_path):
    from server import local_funds

    template = "date,fund,currency,total_return\n2024-01-19,LIQ,{c},100\n2024-01-22,LIQ,{c},100.1"
    for c in ["EUR", "USD"]:
        (tmp_path / (c + ".csv")).write_text(template.format(c=c))
    (tmp_path / "bad.csv").write_text("\ufeff", encoding="utf-8")
    (tmp_path / "duplicate.csv").write_text(template.format(c="USD"))
    research = {"funds": {}, "reports": {}}
    local_funds.load(tmp_path, research, TODAY)
    assert set(research["funds"]) == {"LOCAL-EUR-LIQ", "LOCAL-USD-LIQ"}
    assert sum(1 for r in research["reports"].values() if r["error"]) == 2
    snap = market() | {"research": research}
    row = run(
        snap,
        mode="fund",
        local_mode="fund",
        local="LOCAL-USD-LIQ",
        foreign="LOCAL-EUR-LIQ",
    )["rows"][0]
    assert row["local"] == 100100 and "usd" not in row
    assert row["matured"] == pytest.approx(80080)
    local_funds.load(tmp_path / "no-library", research, TODAY)
    assert not research["funds"] and not research["reports"]


def test_cross_benchmark_matches_by_tenor_and_day():
    shared = {"2024-01-19": [1, 2]}
    market = {
        "credit": {"tenors": [1, 3], "series": {"国债": shared, "国开债": shared}},
        "tenors": [1, 2, 3],
        "series": {
            "cn": {"2024-01-19": [1, 1.9, 2]},
            "cdb": {"2024-01-19": [1, 1.9, 2.004]},
        },
    }
    gov, cdb = credit.benchmarks(market)
    assert gov["ok"] and gov["n"] == 2
    assert not cdb["ok"] and cdb["max"] == 0.4
