from datetime import date, timedelta

import pytest

from server import benchmarks, onshore, spot

TODAY = date(2024, 1, 31)
SORA_HEADER = "value_date,publication_date,sora_pct\n"


def snapshot():
    days = spot.calendar_days(date(2024, 1, 15), TODAY)
    return {
        "onshore": {"series": {"EUR": {str(d): 1 for d in days if d.weekday() < 5}}},
        "benchmarks": {
            "series": {
                "EUR": {"2024-01-15": 3.65, "2024-01-20": 7.3, "2024-01-31": 1},
                "USD": {"2024-01-15": -0.365, "2024-01-22": 0, "2024-01-29": 1},
            }
        },
    }


def run(data, start="2024-01-19", **opts):
    params = {
        "origin": "USD",
        "target": "EUR",
        "local_mode": "benchmark",
        "mode": "benchmark",
        "term": 1,
        "start": start,
        "end": start,
        "spread": 0,
    }
    return spot.simulate(spot.Settings(**(params | opts)), data, TODAY)


def test_both_legs_accrue_at_historical_rates_including_negative_and_zero():
    data = snapshot()
    result = run(data)
    row = result["rows"][0]
    assert result["kind"] == result["localKind"] == "policy"
    assert row["days"] == 3 and row["end"] == "2024-01-22"
    assert row["final"] == round(100000 * 1.0001 * 1.0002**2, 2)
    assert row["local"] == round(100000 * 0.99999**3, 2)
    i = next(i for i, (d, _) in enumerate(result["line"]) if d == row["day"])
    assert result["fundLines"]["annual"][i : i + 2] == [[-0.365, 3.65], [0, 7.3]]
    assert run(data, "2024-01-22")["rows"][0]["local"] == 100000
    rev = run(data, origin="EUR", target="USD")["rows"][0]
    assert rev["delta"] == -row["delta"]


def test_stale_benchmark_excludes_only_affected_windows_without_lookahead():
    data = snapshot()
    assert run(data, "2024-01-26")["rows"][0]["status"] == "missingTarget"
    assert run(data, "2024-01-25", term=2)["stats"]["winRate"] is None
    assert run(data, "2024-01-25")["stats"]["count"] == 1
    data["benchmarks"]["series"]["EUR"]["2024-01-29"] = 0
    assert run(data, "2024-01-29")["rows"][0]["delta"] == -2.74
    result = run(data, "2024-01-26", origin="EUR", target="USD")
    assert result["stats"]["counts"] == {"missingLocal": 1}


def test_benchmark_never_replaces_a_missing_fund_or_an_absent_series():
    data = snapshot()
    with pytest.raises(ValueError, match="货币基金"):
        run(data, mode="fund")
    with pytest.raises(ValueError, match="文件"):
        run(data, target_csv="income")
    data.pop("benchmarks")
    with pytest.raises(ValueError, match="基准利率"):
        run(data)
    assert run(data, mode="cash", local_mode="cash")["rows"][0]["delta"] == 0


def test_sora_uses_publication_day_and_preserves_value_day():
    raw = (SORA_HEADER + "2024-01-18,2024-01-19,3.65\n2024-01-19,2024-01-22,0").encode()
    rates, dates = benchmarks.sora(raw, TODAY)
    assert dates["2024-01-22"] == "2024-01-19"
    data = snapshot()
    data["onshore"]["series"]["SGD"] = data["onshore"]["series"]["EUR"]
    data["benchmarks"]["series"]["SGD"] = rates
    result = run(data, target="SGD")
    assert result["kind"] == "sora"
    assert result["first"] == "2024-01-19"
    assert result["rows"][0]["final"] == round(100000 * 1.0001**3, 2)
    assert run(data, "2024-01-22", target="SGD")["rows"][0]["final"] == 100000


@pytest.mark.parametrize(
    "extra",
    [
        "2024-01-22,2024-01-21,1",
        "2024-01-18,2024-01-22,2",
        "2024-01-20,2024-01-22,nan",
        "2024-01-31,2024-02-01,1",
    ],
)
def test_sora_rejects_bad_observations(extra):
    with pytest.raises(ValueError):
        benchmarks.sora(
            (SORA_HEADER + "2024-01-18,2024-01-19,3.65\n" + extra).encode(), TODAY
        )


def test_coverage_and_policy_validation():
    assert set(benchmarks.NAMES) == onshore.CURRENCIES
    rows = [("2024-01-17", "Euro area", "-0.5")]
    assert benchmarks.policy(rows, "EUR", TODAY) == {"2024-01-17": -0.5}
    for bad in (
        rows * 2,
        [("2024-01-17", "Euro area", "nan")],
        [("2024-01-17", "Japan", "3")],
    ):
        with pytest.raises(ValueError):
            benchmarks.policy(bad, "EUR", TODAY)
    with pytest.raises(ValueError):
        benchmarks.split_bis(b"date,rate\n")


def test_independent_recovery_when_one_currency_fails(monkeypatch):
    days = list(spot.calendar_days(TODAY - timedelta(days=200), TODAY))

    def downloads(rate, offset=0):
        bulk = ["date,country_code,country,rate"]
        sg = [SORA_HEADER.strip()]
        for d in days:
            bulk.extend([f"{d},XM,Euro area,{rate}", f"{d},JP,Japan,0"])
            release = d - timedelta(days=offset)
            sg.append(f"{release - spot.ONE},{release},1")
        return {"bis": "\n".join(bulk).encode(), "sora": "\n".join(sg).encode()}

    raw = downloads(2)
    monkeypatch.setattr(
        benchmarks, "fetch_source", lambda key, *_: (raw[key], "old", "")
    )
    good = benchmarks.refresh(None, TODAY)
    assert good["reports"]["EUR"]["count"] == 201
    assert good["reports"]["CHF"]["state"] == "不可用"
    raw = downloads("nan", 1)
    monkeypatch.setattr(
        benchmarks, "fetch_source", lambda key, *_: (raw[key], "new", "")
    )
    latest = benchmarks.refresh(good, TODAY)
    assert latest["reports"]["JPY"]["sha256"] == "new"
    for c in ("EUR", "SGD"):
        assert latest["reports"][c]["state"] == "缓存"
        assert latest["reports"][c]["sha256"] == "old"
        assert latest["series"][c] == good["series"][c]
    assert latest["soraDates"] == good["soraDates"]
    monkeypatch.setattr(benchmarks, "fetch_source", lambda *_: (b"", None, "offline"))
    assert benchmarks.refresh(good, TODAY)["series"] == good["series"]
