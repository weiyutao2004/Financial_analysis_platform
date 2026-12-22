"""A small, explicit local fill model to illustrate the upload contract."""

import argparse
import json
import sys
from math import floor
from pathlib import Path
from statistics import median

from hosted import score

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from hengchuan import ResearchClient, StrategyClient, fingerprint


def prepare(mode, symbol, benchmark):
    client = ResearchClient.from_env()
    quotes = client.datasets()["quotes"]
    versions = {c: quotes[c]["version"] for c in (symbol, benchmark)}
    histories = [client.bars(c, v) for c, v in versions.items()]
    # Use only a recent continuous, event-free window. This example deliberately
    # does not reproduce the platform ledger's entitlements and liquidity caps.
    dates = sorted(
        set().union(*(set(h["gaps"]) | {r["d"] for r in h["rows"]} for h in histories))
    )
    books = [{r["d"]: r for r in h["rows"]} for h in histories]
    tail = []
    for d in reversed(dates):
        if any(
            d not in b or b[d]["flags"] or b[d]["dividend"] or b[d]["units"] != 1
            for b in books
        ):
            break
        tail.append(d)
        if len(tail) >= 60:
            break
    if len(tail) < 16:
        raise ValueError("Choose another pair with at least 16 recent clean bars")
    rows = [books[0][d] for d in reversed(tail)]
    prices = [r["total"] for r in rows]
    # Fit only on the first ten sessions, before the first signal.
    model = {"threshold": median(prices[i] / prices[i - 5] - 1 for i in range(5, 10))}
    params = {"allocation": 0.5}
    capital = cash = high = 100000
    qty = 0
    dd = 0
    target = None
    series, orders, signals = [], [], []
    for i, bar in enumerate(rows[10:], 10):
        d = bar["d"]
        if target is not None:
            px = bar["o"]
            desired = floor((cash + qty * px) * target.get(symbol, 0) / px / 100) * 100
            delta = desired - qty
            if delta:
                orders.append(
                    {
                        "signal": rows[i - 1]["d"],
                        "d": d,
                        "code": symbol,
                        "qty": delta,
                        "open": px,
                        "price": px,
                        "fee": 0,
                        "impact": 0,
                    }
                )
                cash -= delta * px
                qty = desired
        nav = cash + qty * bar["c"]
        high = max(high, nav)
        dd = min(dd, nav / high - 1)
        series.append(
            {
                "d": d,
                "nav": nav,
                "cash": cash,
                "positions": {symbol: qty},
                "benchmark": capital
                * books[1][d]["total"]
                / books[1][rows[10]["d"]]["total"],
            }
        )
        target = score(symbol, prices[i - 5 : i + 1], params, model)
        signals.append({"d": d, "target": target})
    report = {
        "stats": {"gain": series[-1]["nav"] / capital - 1, "dd": dd},
        "series": series,
        "orders": orders,
        "signals": signals,
        "trainingEnd": rows[9]["d"],
        "assumptions": "Next open sizing, no fees or volume constraint. Benchmark is a total return index.",
    }
    code = (HERE / "hosted.py").read_bytes()
    raw = json.dumps(model, sort_keys=True).encode()
    manifest = {
        "mode": mode,
        "project": "SDK · Momentum",
        "symbol": symbol,
        "benchmark": benchmark,
        "versions": versions,
        "start": series[0]["d"],
        "end": series[-1]["d"],
        "capital": capital,
        "every": 1,
        "parameters": params,
        "code_sha256": fingerprint(code),
        "costs": {
            "commission": 0,
            "slippage": 0,
            "minimum": 0,
            "spreadCost": 0,
            "lot": 100,
            "participation": 100,
        },
    }
    if mode == "A":
        manifest.update(source=code.decode(), model=model)
    else:
        manifest["model"] = {"format": "json", "sha256": fingerprint(raw)}
    return manifest, report, raw


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["A", "B"])
    parser.add_argument("--symbol", default="511090")
    parser.add_argument("--benchmark", default="511360")
    parser.add_argument("--upload", action="store_true")
    args = parser.parse_args()
    manifest, report, raw = prepare(args.mode, args.symbol, args.benchmark)
    print(report["stats"])
    if args.upload:
        client = StrategyClient.from_env()
        result = client.upload(
            manifest, report, request_id=fingerprint([manifest, report])
        )
        if args.mode == "B":
            folder = Path(result["id"])
            folder.mkdir(exist_ok=True)
            (folder / "model.json").write_bytes(raw)
            (folder / "params.json").write_text(
                json.dumps(manifest["parameters"]), encoding="utf-8"
            )
            (folder / "symbol.txt").write_text(args.symbol, encoding="utf-8")
        print(result)


if __name__ == "__main__":
    main()
