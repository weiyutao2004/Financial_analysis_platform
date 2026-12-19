"""Fund coverage in the catalog and cashflows in the spot simulator."""

from copy import deepcopy
from datetime import date

import pytest

from server import main, onshore, spot, store

CODE = "202301"
LAST = date(2026, 12, 18)
ENTRY = date(2024, 1, 16)


@pytest.fixture
def snapshot():
    days = list(spot.calendar_days(date(2020, 1, 1), LAST))
    recent = {
        "name": "南方现金增利货币 A",
        "currency": "CNY",
        "kind": "domestic",
        "source": CODE,
        "rows": [{"day": str(d), "income": 0.4, "rate": 1.46} for d in days[-20:]],
    }
    return {
        "asof": str(LAST),
        "series": {"cn": {}, "cdb": {}, "us": {}},
        "research": {"funds": {CODE: recent}},
        "onshore": {
            "series": {
                CODE: {str(d): 0.4 for d in days},
                "h10": {str(d): 7 for d in days if d.weekday() < 5},
            }
        },
    }


def simulate(snapshot, start=ENTRY):
    cfg = spot.Settings(
        local=CODE, mode="cash", spread=0, term=1, start=start, end=start
    )
    return spot.simulate(cfg, snapshot, LAST)


def test_market_and_spot_share_history_and_preserve_raw_feeds(snapshot, monkeypatch):
    original = deepcopy(snapshot)
    monkeypatch.setattr(store, "market", lambda _: snapshot)
    monkeypatch.setattr(store, "versions", list)
    market = main.market()
    history = market["domesticHistory"][CODE]
    assert history["coverage"] == {
        "long": 2544,
        "recent": 20,
        "overlap": 20,
        "income": 2544,
        "rates": 20,
    }
    assert len(history["rows"]) == 2544
    assert history["rows"][0] == {"day": "2020-01-01", "income": 0.4}
    assert history["rows"][-20:] == snapshot["research"]["funds"][CODE]["rows"]
    result = simulate(snapshot)
    assert result["first"] == "2020-01-01"
    assert result["fundLines"]["annual"][0] == [None, 0]
    assert result["rows"][0]["local"] == 100004
    assert result["rows"][0]["delta"] == -4
    assert snapshot == original


def test_merge_keeps_real_zero_and_overlapping_non_null_fields(snapshot):
    recent = snapshot["research"]["funds"][CODE]
    recent["rows"] = [
        {"day": "2026-12-17", "rate": 0, "income": None},
        {"day": "2026-12-18", "rate": 0.1, "income": 0},
        {"day": "2026-12-19", "rate": 0.2, "income": 0.3},
    ]
    product = onshore.extended_funds(snapshot)[CODE]
    assert product["coverage"]["overlap"] == 2
    assert product["coverage"]["income"] == 2545
    assert product["rows"][-3]["income"] == 0.4
    assert product["rows"][-3]["rate"] == 0
    assert product["rows"][-2:] == recent["rows"][-2:]


@pytest.mark.parametrize("null_value", [True, False])
def test_missing_income_excludes_only_affected_windows(snapshot, null_value):
    series = snapshot["onshore"]["series"][CODE]
    if null_value:
        series["2024-01-17"] = None
    else:
        del series["2024-01-17"]
    result = simulate(snapshot)
    assert result["stats"]["counts"] == {"missingLocal": 1}
    assert result["stats"]["count"] == 0 and result["stats"]["winRate"] is None
    assert "delta" not in result["rows"][0]
    assert simulate(snapshot, date(2024, 1, 17))["rows"][0]["delta"] == -4
    series["2024-01-17"] = 0
    result = simulate(snapshot)
    assert result["stats"]["ties"] == result["stats"]["count"] == 1
    assert result["rows"][0]["delta"] == 0


def test_long_only_can_earn_without_annual_rates_no_fund_cannot(snapshot):
    snapshot["research"]["funds"].clear()
    assert onshore.extended_funds(snapshot)[CODE]["coverage"]["rates"] == 0
    result = simulate(snapshot)
    assert result["fundLines"]["annual"] is None
    assert result["rows"][0]["delta"] == -4
    del snapshot["onshore"]["series"][CODE]
    with pytest.raises(ValueError, match="CNY"):
        simulate(snapshot)
    snapshot["research"]["funds"][CODE] = {"currency": "CNY", "rows": []}
    with pytest.raises(ValueError, match="CNY"):
        simulate(snapshot)
