"""Chart-only fund yields must never bridge a missing settlement input."""

from copy import deepcopy
from datetime import date, timedelta
from decimal import Decimal
from math import prod

import pytest

from server import backtest, fund_rates, main, spot, store

START = date(2024, 1, 1)
END = date(2024, 1, 31)
ONE = timedelta(days=1)


def series(n=31, income=0.4):
    return {
        "kind": "domestic",
        "currency": "CNY",
        "name": "测试基金",
        "rows": [{"day": str(START + i * ONE), "income": income} for i in range(n)],
    }


def market():
    domestic = series()
    return {
        "asof": str(END),
        "series": {"cn": {}, "cdb": {}, "us": {}},
        "research": {
            "funds": {
                "000198": domestic | {"rows": [domestic["rows"][-1] | {"rate": 1.47}]},
                "VMFXX": {
                    "kind": "rate",
                    "currency": "USD",
                    "name": "US",
                    "rows": [
                        {"day": "2024-01-01", "rate": 3.5},
                        {"day": "2024-01-05", "rate": 3.8},
                        {"day": "2024-01-09", "rate": 4.0},
                        {"day": "2024-01-22", "rate": 4.1},
                        {"day": "2024-01-31", "rate": 4.3},
                    ],
                },
            }
        },
        "onshore": {
            "series": {
                "000198": {r["day"]: r["income"] for r in domestic["rows"]},
                "h10": {r["day"]: 7 for r in domestic["rows"]},
            }
        },
    }


@pytest.mark.parametrize(
    ("code", "method", "income", "expected"),
    [
        (
            "202301",
            "simple",
            [0.2793, 0.2773, 0.2797, 0.2799, 0.2799, 0.2812, 0.2779],
            1.019497142857,
        ),
        (
            "000198",
            "compound",
            [0.2201, 0.2211, 0.2187, 0.2168, 0.2168, 0.216, 0.234],
            0.808063471674,
        ),
    ],
)
def test_calendar_window_including_weekends_and_authoritative_zero(
    code, method, income, expected
):
    product = series(8)
    for r, v in zip(product["rows"][:7], income, strict=True):
        r["income"] = v
    product["rows"][-1]["rate"] = 0
    before = deepcopy(product)
    points = fund_rates.curve(code, product)
    assert set(points) == {"2024-01-07", "2024-01-08"}
    assert points["2024-01-07"][0] == pytest.approx(expected)
    assert points["2024-01-07"][1] == method
    assert points["2024-01-08"] == (0, "reported")
    assert product == before


def test_same_snapshot_alternate_requires_consistent_income():
    product = series(7)
    other = series(7)
    other["rows"][-1]["rate"] = 1.45
    alternatives = {"cny": {"202301": other}}

    def latest():
        return fund_rates.curve("202301", product, alternatives)["2024-01-07"]

    assert latest() == (1.45, "alternate")
    other["rows"][-1]["income"] = 0.5
    assert latest()[1] == "simple"
    product["rows"][-1]["rate"] = -0.1
    assert latest() == (-0.1, "reported")


def test_only_short_interior_gaps_are_interpolated_by_calendar_day():
    product = series(0) | {
        "kind": "rate",
        "rows": [
            {"day": "2024-01-01", "rate": None},
            {"day": "2024-01-02", "rate": -1},
            {"day": "2024-01-10", "rate": 1},
            {"day": "2024-01-19", "rate": 0},
            {"day": "2024-01-20", "rate": None},
        ],
    }
    points = fund_rates.curve("sample", product)
    assert points["2024-01-03"] == (-0.75, "interpolated")
    assert points["2024-01-06"] == (0, "interpolated")
    assert points["2024-01-09"] == (0.75, "interpolated")
    assert len(points) == 10
    assert "2024-01-11" not in points and "2024-01-18" not in points
    assert "2024-01-01" not in points and "2024-01-20" not in points
    assert not fund_rates.curve("index", product | {"kind": "nav"})


def test_market_and_spot_agree_without_changing_raw_history(monkeypatch):
    snapshot = market()
    original = deepcopy(snapshot)
    monkeypatch.setattr(store, "market", lambda _: snapshot)
    monkeypatch.setattr(store, "versions", list)
    data = main.market()
    charts = data["fundYields"]
    cfg = spot.Settings(term=1, spread=0)
    result = spot.simulate(cfg, snapshot, END)
    lines = result["fundLines"]
    assert lines["annual"] is not None
    i = next(i for i, (d, _) in enumerate(result["line"]) if d == "2024-01-08")
    assert lines["annual"][i] == [None, None]
    assert lines["sources"][i] == ["compound", "interpolated"]
    assert lines["displayAnnual"][i][1] == pytest.approx(3.95)
    assert lines["basis"][i] == (("2024-01-09", 0.4), ("2024-01-05", 3.8))
    for j, (d, _) in enumerate(result["line"]):
        for leg, code in enumerate(("000198", "VMFXX")):
            value, source = charts[code].get(d, (None, None))
            assert lines["displayAnnual"][j][leg] == value
            assert lines["sources"][j][leg] == source
    rev = spot.simulate(
        spot.Settings(
            origin="USD", target="CNY", local="VMFXX", foreign="000198", term=1
        ),
        snapshot,
        END,
    )
    assert rev["fundLines"]["displayAnnual"][i] == lines["displayAnnual"][i][::-1]
    assert rev["fundLines"]["basis"][i] == lines["basis"][i][::-1]
    assert snapshot == original
    assert data["domesticHistory"]["000198"]["coverage"]["rates"] == 1
    assert "rate" not in data["domesticHistory"]["000198"]["rows"][7]


@pytest.mark.parametrize("missing", ["delete", "null"])
def test_income_gap_may_be_plotted_but_never_capitalized(missing):
    s = market()
    income = s["onshore"]["series"]["000198"]
    if missing == "delete":
        del income["2024-01-09"]
    else:
        income["2024-01-09"] = None
    result = spot.simulate(spot.Settings(term=1, spread=0, mode="cash"), s, END)
    rows = {row["day"]: row for row in result["rows"]}
    assert rows["2024-01-08"]["status"] == "missingLocal"
    assert "delta" not in rows["2024-01-08"]
    assert rows["2024-01-09"]["local"] == 100004
    lines = result["fundLines"]
    src = {d: lines["sources"][i][0] for i, (d, _) in enumerate(result["line"])}
    assert src["2024-01-09"] == src["2024-01-12"] == "interpolated"
    assert src["2024-01-16"] == "compound"
    assert lines["cumulative"][-1][0] is None


def test_future_quote_changes_picture_but_not_earlier_interest_or_expiry():
    s = market()
    cfg = spot.Settings(term=1, spread=0, start="2024-01-08", end="2024-01-08")
    before = spot.simulate(cfg, s, END)
    s["research"]["funds"]["VMFXX"]["rows"][2]["rate"] = 1
    after = spot.simulate(cfg, s, END)
    assert before["fundLines"]["displayAnnual"] != after["fundLines"]["displayAnnual"]
    assert before["rows"] == after["rows"]
    assert after["rows"][0]["final"] == round(100000 * (1 + 3.8 / 36500), 2)
    late = spot.simulate(
        spot.Settings(term=1, start="2024-01-18", end="2024-01-18"), s, END
    )
    assert late["rows"][0]["status"] == "missingUsd"


def test_imported_income_without_reported_rates_has_display_only_curve():
    data = "date,fund,currency,per10k,published\n" + "".join(
        f"{d},EXAMPLE,EUR,{v},{d}\n"
        for d, v in ((START + i * ONE, -0.15 if i == 0 else 0) for i in range(7))
    )
    result = main.research_import(backtest.Files(income=data))
    product = result["funds"]["FILE-EXAMPLE"]
    assert all("rate" not in r for r in product["rows"])
    value, method = result["fundYields"]["FILE-EXAMPLE"]["2024-01-07"]
    assert method == "compound"
    expected = (
        prod(1 + Decimal(str(r["income"])) / 10000 for r in product["rows"])
        ** (Decimal(365) / 7)
        - 1
    ) * 100
    assert value == pytest.approx(float(expected))


def test_long_history_is_recomputed_before_filtering_to_joint_trade_days():
    """Reproduce the 2,545 / 20 coverage pattern with deterministic input."""
    first, last = date(2020, 1, 1), date(2026, 12, 19)
    income = {str(d): 0.4 for d in spot.calendar_days(first, last)}
    product = series(0) | {
        "rows": [{"day": d, "income": 0.4, "rate": 1.46} for d in list(income)[-20:]]
    }
    snap = market()
    snap["research"]["funds"]["202301"] = product
    snap["research"]["funds"]["VMFXX"]["rows"] = [
        {"day": str(d), "rate": 3.89}
        for d in spot.calendar_days(first - ONE, last)
        if d.weekday() < 5
    ]
    snap["onshore"]["series"] = {
        "202301": income,
        "h10": {str(d): 7 for d in spot.calendar_days(first + ONE, date(2026, 12, 11))},
    }
    result = spot.simulate(spot.Settings(local="202301"), snap, last)
    lines = result["fundLines"]
    assert len(income) == 2545
    assert len(result["line"]) == 1623
    assert sum(a is not None for a, _ in lines["annual"]) == 10
    assert sum(None not in pair for pair in lines["displayAnnual"]) == 1620
    assert lines["displayAnnual"][0][0] is None
    assert lines["sources"][3][0] == "simple"
    assert lines["sources"][-1][0] == "reported"
