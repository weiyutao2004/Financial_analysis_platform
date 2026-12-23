import argparse
from pathlib import Path

from download_data import download

import hengchuan as hc


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--symbol", default="511090")
    p.add_argument("--benchmark", default="511360")
    p.add_argument("--strategy", default="strategies/ridge.py")
    p.add_argument("--offline", action="store_true")
    p.add_argument(
        "--native", action="store_true", help="Only for trusted local Python"
    )
    p.add_argument("--output", default="reports/latest")
    args = p.parse_args()
    packet = (
        hc.load_snapshot("data/snapshot.json")
        if args.offline
        else download(args.symbol, args.benchmark)
    )
    panel = packet["data"]
    # Pick the latest usable common interval without dropping days inside it.
    tail = []
    for d in reversed(panel["calendar"]):
        if any(not b.get(d) or b[d]["flags"] for b in panel["books"].values()):
            if len(tail) >= 100:
                break
            tail = []
            continue
        tail.append(d)
        if len(tail) == 480:
            break
    days = tail[::-1]
    if len(days) < 100:
        raise ValueError("Select two ETFs with >=100 consecutive verified sessions")
    a, b = int(len(days) * 0.6), int(len(days) * 0.8)
    result = hc.backtest(
        args.strategy,
        packet,
        symbol=args.symbol,
        benchmark=args.benchmark,
        runtime="native" if args.native else "wasi",
        train=(days[0], days[a - 1]),
        validation=(days[a], days[b - 1]),
        test=(days[b], days[-1]),
        parameters={"weight": 0.7, "alpha": 1.0},
        commission=1,
        minimum=5,
        slippage=2,
        spread_cost=1,
        participation=1,
        lot=100,
        capital=100000,
    )
    print(result.summary())
    print("Report", result.save(Path(args.output)) / "report.html")


if __name__ == "__main__":
    main()
