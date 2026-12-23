"""Independent, hand-calculated ETF ledger examples, prefix invariance and HTTP ACLs."""

import json
import math
import struct
from copy import deepcopy
from datetime import date, timedelta
from time import sleep

import pytest
from pydantic import ValidationError

from server import etf, store
from server import etf_data as data
from server.etf_audit import compare
from server.etf_backtest import Strategy, simulate
from server.etf_research import Study, study

pytest_plugins = ("test_workspaces",)
A = "511090"
B = "511360"
D = [str(date(2025, 1, 6) + timedelta(i)) for i in range(200) if i % 7 < 5]


def make(prices):
    return [
        {
            "d": D[i],
            "o": p,
            "c": p,
            "h": p,
            "l": p,
            "v": 100000,
            "a": p * 100000,
            "f": 1.0,
        }
        for i, p in enumerate(prices)
    ]


def book(rows, code=A):
    return {b["d"]: b for b in data.adjusted(code, rows)}


def settings(**changes):
    return Strategy(
        **(
            {
                "versions": {A: 1},
                "weights": {A: 100},
                "capital": 10000,
                "benchmark": A,
                "commission": 0,
                "slippage": 0,
                "spreadCost": 0,
                "stop": 0,
                "rule": "fixed",
                "frequency": 100,
            }
            | changes
        )
    )


def test_dividend_split_receivable_nav_and_reinvestment():
    raw = make([100, 100, 98, 49, 50])
    raw[2].update(cash=2, pay=D[4], f=100 / 98)
    raw[3].update(cash=0, split=2, f=2 * 100 / 98)
    raw[4]["f"] = raw[3]["f"]
    bars = book(raw)
    assert [b["total"] for b in bars.values()] == pytest.approx(
        [100, 100, 100, 100, 100 * 50 / 49]
    )
    assert [b["adj"] * b["c"] for b in bars.values()] == pytest.approx(
        [100, 100, 100, 100, 100 * 50 / 49]
    )
    r = simulate(settings(), {A: bars}, D[:5], {})
    assert r["strategy"] == r["benchmark"]
    assert r["income"] == 200 and r["price"] == 0
    assert r["strategy"]["gain"] == pytest.approx(0.02)
    assert [b["cash"] for b in r["series"]] == [10000, 0, 0, 0, 200]
    assert [b["pending"] for b in r["series"]] == [0, 0, 200, 200, 0]
    assert [b["positions"][A] for b in r["series"]] == [0, 100, 100, 200, 200]
    assert [b["nav"] for b in r["series"]] == [10000, 10000, 10000, 10000, 10200]
    # Buying ex-dividend carries no prior entitlement.
    late = simulate(settings(start=D[1]), {A: bars}, D[:5], {})
    assert late["income"] == 0


def test_same_day_split_cash_and_ex_date_sale():
    raw = make([100, 100, 49, 49])
    raw[2].update(cash=2, pay=D[3], split=2)
    bars = book(raw)
    assert bars[D[2]]["ret"] == 0
    cfg = settings(frequency=1, rule="fixed")
    from server.etf_backtest import Ledger

    ledger = Ledger(cfg, [A])
    ledger.positions[A] = 100
    ledger.cash = 0
    ledger.pending = (D[1], {})
    ledger.open(D[2], {A: bars[D[2]]}, {A: bars[D[1]]})
    assert ledger.orders[0]["qty"] == -200
    assert ledger.nav == 10000 and ledger.cash == 9800
    ledger.open(D[3], {A: bars[D[3]]}, {A: bars[D[2]]})
    assert ledger.cash == 10000 and not ledger.due


def test_implied_never_available_and_known_disputes_block():
    raw = make([100, 100, 99, 99])
    raw[2]["f"] = raw[3]["f"] = 100 / 99
    bars = book(raw)
    with pytest.raises(ValueError, match="推算"):
        simulate(settings(), {A: bars}, D[:4], {})
    result = simulate(settings(estimates=True), {A: bars}, D[:4], {})
    assert result["series"][-1]["pending"] == 100
    assert result["series"][-1]["cash"] == 0
    assert result["income"] == 100 and result["strategy"]["gain"] == 0
    raw[1]["d"] = "2025-09-23"
    rows = book(raw[:2], "511260")
    with pytest.raises(ValueError, match="分歧"):
        simulate(settings(estimates=True), {A: rows}, list(rows), {})
    with pytest.raises(ValueError, match="缺少行情"):
        simulate(settings(), {A: {D[0]: bars[D[0]], D[2]: bars[D[2]]}}, D[:3], {})


def test_next_open_price_lot_budget_costs_and_limit():
    bars = book(make([100, 101, 102, 103]))
    cfg = settings(
        capital=50000,
        slippage=2,
        spreadCost=2,
        commission=1,
        minimum=5,
        participation=0.21,
    )
    r = simulate(cfg, {A: bars}, D[:4], {})
    assert len(r["orders"]) == 1 and r["limited"] == 1
    o = r["orders"][0]
    assert o["signal"] == D[0] and o["d"] == D[1]
    assert o["qty"] == 200 and o["price"] == pytest.approx(101 * 1.0003)
    assert o["fee"] == 5 and r["impact"] == pytest.approx(6.06)
    assert r["series"][-1]["nav"] == pytest.approx(50000 + 400 - 5 - 6.06)
    assert r["price"] == pytest.approx(400)
    assert r["monthly"]["2025-01"] == pytest.approx(r["strategy"]["gain"])
    assert all(v["cash"] >= 0 for v in r["series"])


def market():
    n = 120
    a = book(make([100 + math.sin(i / 4) + i * 0.01 for i in range(n)]))
    b = book(make([100 + 0.04 * math.cos(i / 6) for i in range(n)]), B)
    for i, d in enumerate(D[:n]):
        a[d]["a"] = 1e7 + 1e6 * math.cos(i)
    curves = {
        d: {
            "G30": 2.5 + math.sin(i / 7) * 0.1,
            "G10": 1.9 + 0.01 * math.sin(i / 9),
            "AAA-G": 1 + 0.05 * math.cos(i / 8),
            "Slope": 0.1 * math.cos(i / 7),
        }
        for i, d in enumerate(D[:n])
    }
    return {A: a, B: b}, curves


@pytest.mark.parametrize(
    "rule", ["duration", "spread", "slope", "custom", "fixed", "liquidity", "momentum"]
)
def test_prefix_invariance_and_execution_order(rule):
    books, curves = market()
    days = D[:120]
    cfg = settings(
        versions={A: 1, B: 2},
        weights={A: 50, B: 50},
        rule=rule,
        frequency=3,
        defensive=B,
        lot=1,
        participation=100,
        threshold=0,
    )
    r = simulate(cfg, books, days, curves)
    assert r["orders"]
    assert all(order["signal"] < order["d"] for order in r["orders"])
    cut = days[73]
    altered = deepcopy(books)
    shifted = deepcopy(curves)
    for d in days[74:]:
        shifted[d] = {"G30": 15.0}
        for code in books:
            altered[code][d].update(c=88, o=89, total=900, v=10, a=20)
    other = simulate(cfg, altered, days, shifted)
    prefix = simulate(cfg, books, days[:74], curves)
    for key in ("orders", "signals", "series", "benchmarkOrders"):
        assert (
            [v for v in r[key] if v["d"] <= cut]
            == prefix[key]
            == [v for v in other[key] if v["d"] <= cut]
        )
    if rule in ("duration", "custom", "slope", "spread"):
        assert all(v["known"] < v["d"] for v in r["signals"] if v["known"])
    assert sum(r["series"][-1]["positions"].values()) >= 0


def test_today_volume_close_cannot_size_open_order():
    bars = book(make([100, 100, 100]))
    other = deepcopy(bars)
    other[D[1]].update(c=1, v=1)
    assert (
        simulate(settings(), {A: bars}, D[:3], {})["orders"]
        == simulate(settings(), {A: other}, D[:3], {})["orders"]
    )
    with pytest.raises(ValidationError):
        settings(delay=0)
    with pytest.raises(ValueError):
        simulate(settings(weights={A: 101}), {A: bars}, D[:3], {})


def test_correlations_stress_and_missing_points():
    books, curves = market()
    for i, d in enumerate(D[1:120], 1):
        g = curves[d]["G30"] - curves[D[i - 1]]["G30"]
        s = curves[d]["AAA-G"] - curves[D[i - 1]]["AAA-G"]
        books[A][d]["ret"] = (-12 * g - 5 * s) / 100
    study_cfg = Study(
        versions={A: 1},
        code=A,
        rate="G30",
        factor="G30",
        holdings={A: 100000},
        shock=10,
        spread=20,
    )
    r = study(study_cfg, books, D[:120], curves)
    assert r["risk"][0]["model"]["beta"] == pytest.approx([-12, -5])
    assert r["risk"][0]["dv01"] == pytest.approx(120)
    assert r["risk"][0]["pnl"] == pytest.approx(-2200)
    assert r["risk"][0]["model"]["r2"] == pytest.approx(1)
    del curves[D[15]]
    again = study(study_cfg, books, D[:120], curves)
    assert len(again["points"]) == len(r["points"]) - 3
    assert again["rolling"][30] is None


def encode(rows, code=A):
    ds = [int(b["d"].replace("-", "")) for b in rows]
    meta = json.dumps(
        {
            "n": len(rows),
            "code": code,
            "cols": data.COLUMNS,
            "start": ds[0],
            "end": ds[-1],
        }
    ).encode()
    return (
        b"ETH1"
        + struct.pack("<I", len(meta))
        + meta
        + struct.pack(f"<{len(ds)}i", *ds)
        + b"".join(struct.pack("<f", r[k]) for k in "ohlcvaf" for r in rows)
    )


def test_feed_guards_and_archive():
    rows = make([100, 101, 102])
    assert data.decode(encode(rows), A) == rows
    for raw in [
        encode(rows, B),
        encode(rows[:2] + rows),
        encode(rows)[:-1],
        encode([*rows[:-1], dict(rows[-1], v=0)]),
        encode([*rows[:-1], dict(rows[-1], c=float("nan"))]),
    ]:
        with pytest.raises(ValueError):
            data.decode(raw, A)
    with pytest.raises(ValueError):
        data.merge(rows, rows[:2], D[0])
    with pytest.raises(ValueError):
        data.merge(rows, [rows[0], rows[2]], D[0])
    count, issues = compare(
        data.adjusted(A, rows),
        b",CLOSE\n2025-01-06,50\n2025-01-07,50.5\n2025-01-08,50.5\n",
    )
    assert count == 2 and len(issues) == 1


def test_incremental_outage_versions_access_and_isolation(site, monkeypatch):
    host, new = site
    ops, alice, bob = new("admin"), new("alice"), new("bob")
    base = "/api/admin/etf"
    assert host.get("/api/etf").status_code == 401
    assert alice.get(base).status_code == 403
    assert alice.post(base + "/run", json={}).status_code == 403
    assert ops.get("/api/etf").status_code == 403
    days = make([100, 100, 101])

    def fake(url):
        if url.endswith(".bin"):
            return encode(days, url.split("/")[-1][:6])
        raise ValueError("offline")

    monkeypatch.setattr(data, "fetch", fake)
    versions = store.versions()

    def refresh():
        assert ops.post(
            base + "/run", json={"codes": [A], "enabled": True, "hour": 21}
        ).is_success
        for _ in range(150):
            obj = ops.get(base).json()
            if not obj["busy"]:
                return obj
            sleep(0.03)
        raise AssertionError("job stalled")

    one = refresh()
    assert len(one["catalog"]) == 53 and one["nextRun"]
    first = one["quotes"][A]["version"]
    assert refresh()["changed"] == 0
    days[:] = make([100, 100, 101, 102])[1:]
    two = refresh()
    assert two["quotes"][A]["count"] == 4 and two["changed"] == 1
    assert len(etf.load(A, first)) == 3
    days.clear()
    fail = refresh()
    assert fail["errors"] and fail["quotes"] == two["quotes"]
    assert store.versions() == versions
    payload = {"watchlist": ["etf:" + A], "etfPlan": "personal-only"}
    assert alice.put("/api/preferences", json=payload).is_success
    assert "personal-only" not in bob.get("/api/session").text
    assert "personal-only" not in ops.get(base).text
    path = base + "/" + A + "/import"
    patch = b"code,date,cash,pay,split\n511090,2025-01-08,1,2025-01-09,1\n"
    assert alice.post(path, content=patch).status_code == 403
    assert (
        ops.post(path, content=patch.replace(b"511090", b"511360")).status_code == 422
    )
    assert ops.post(path, content=patch).is_success
    v = alice.get("/api/etf").json()["quotes"][A]["version"]
    assert v != first
    result = alice.post(
        "/api/etf/backtest", json=settings(versions={A: v}).model_dump()
    )
    assert result.status_code == 200 and result.json()["income"] == 100
    assert bob.get(f"/api/etf/{B}/{v}").status_code == 404
    assert store.versions() == versions


def test_incremental_factor_rebase_preserves_old_wealth_and_new_event():
    prior = make([100, 100, 100])
    latest = make([100, 100, 100, 99])[1:]
    for row in latest[:-1]:
        row["f"] = 0.99
    combined = data.merge(prior, latest, D[0])
    assert combined[:3] == prior
    assert data.merge(combined, latest, D[0]) == combined
    assert book(combined)[D[3]]["dividend"] == pytest.approx(1)
    latest[1]["f"] = 0.95
    with pytest.raises(ValueError, match="修订"):
        data.merge(prior, latest, D[0])


def test_reverse_split_requires_confirmation_even_in_estimate_mode():
    raw = make([10, 10, 100])
    raw[0]["f"] = raw[1]["f"] = 10
    rows = book(raw)
    assert rows[D[2]]["total"] == pytest.approx(100)
    with pytest.raises(ValueError, match="折算待核"):
        simulate(settings(estimates=True), {A: rows}, D[:3], {})
    patch = f"code,date,cash,split\n{A},{D[2]},0,0.1\n".encode()
    fixed = data.overrides(patch, A, raw, D[0])
    replay = simulate(settings(), {A: book(fixed)}, D[:3], {})
    assert replay["series"][-1]["positions"][A] == 100
    assert replay["strategy"]["gain"] == 0


def test_tracking_error_and_net_creations_require_nav_and_common_sessions():
    raw = make([100] * 62)
    for i, row in enumerate(raw):
        row.update(shares=1000 + i, nav=100 + i, index_tr=100 + i)
    rows = list(book(raw).values())
    data.disclosures(rows, D[:62])
    assert rows[1]["flow"] == 101
    assert rows[-1]["tracking"] == pytest.approx(0)
    assert "tracking" not in rows[59]
    raw[30].pop("nav")
    rows = list(book(raw).values())
    data.disclosures(rows, D[:62])
    # The next creation estimate needs both share counts, but only today's NAV.
    assert "flow" not in rows[30] and rows[31]["flow"] == 131
    assert "tracking" not in rows[-1]
