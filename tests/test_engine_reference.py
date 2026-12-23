"""Frozen v0.19.0 reference. Golden hashes cover every row, including cash and fees."""

from test_etf import A, B, D, book, make, settings
from test_strategy_lab import config, panel

from server import etf_backtest as bt
from server import etf_features as ft
from server.strategy_runner import digest


def references():
    p = panel()
    cfg = config()
    raw = make([100, 104, 102, 51, 50, 49])
    raw[1].update(cash=0, v=300)
    raw[2].update(cash=2, pay=D[4])
    raw[3].update(cash=0, split=2)
    results = {
        "features": [[ft.features(p, cfg, i), d] for i, d in enumerate(D)],
        "samples": [ft.samples(p, cfg, k) for k in ("train", "validation", "test")],
        "actions": bt.simulate(
            settings(
                commission=2,
                minimum=5,
                slippage=3,
                spreadCost=2,
                capital=100000,
                participation=10,
                frequency=1,
            ),
            {A: book(raw)},
            D[: len(raw)],
            {},
        ),
    }
    for rule in ("fixed", "duration", "momentum", "liquidity"):
        plan = settings(
            versions={A: 1, B: 2},
            rule=rule,
            weights={A: 60, B: 30},
            benchmark=B,
            factor="G10",
            threshold=30,
            compare="any",
            frequency=5,
            capital=100000,
        )
        results[rule] = bt.simulate(plan, p.books, D, p.curves)
    return {k: digest(r) for k, r in results.items()}


def test_engine_reference():
    assert references() == GOLDEN


def test_gap_sizing_even_when_nav_is_unchanged():
    rows = make([100, 104])
    rows[1]["cash"] = 0
    r = bt.simulate(
        settings(capital=100000, weights={A: 50}), {A: book(rows)}, D[:2], {}
    )
    assert r["orders"][0]["qty"] == 500
    assert r["series"][1]["cash"] == 48000
    assert r["series"][1]["nav"] == 100000


GOLDEN = {
    "features": "e2e528fab22e0f61ed53ceaa115e8b87cd70f37fb51801a5489c890f48a49f3f",
    "samples": "a338a558ca8e8c6c762e5d23dd874cf3103fa8bf7b8bdea107d86256e5d2e44c",
    "actions": "3cab383655d3d1b6e760ff6a707f9bda6912b17ecefdd392e2f76f706cdd5f42",
    "fixed": "05babbd8a3edd4aa7a561d820ec644887bbef6ecd826674f246a0874def49f6e",
    "duration": "8273714d5ee8160c15ca591611eecf385e446589a84f58c68166a853a0dfce76",
    "momentum": "4bb752b4cb846b814a520d4c7dc505340fcff3fceed05e3bb71aaf73214321f9",
    "liquidity": "7414e7a05aa81ee36f4ee839d84367ed9a952ebdd5c03118f664b6c3cc130d9e",
}
