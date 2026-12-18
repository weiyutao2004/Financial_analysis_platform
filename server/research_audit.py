"""Re-run the local USD/CNH research checks. Optional network calls are read-only."""

import argparse
import itertools
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from statistics import mean

from . import store
from .backtest import Settings, simulate
from .market import fetch
from .research import ARCHIVE_HASH, USD, domestic


def check(data):
    result = data["research"]
    for k, r in result["reports"].items():
        print(k, r["state"], r["count"], r["last"], r["sha256"] or r["error"])
    for k, digest in ARCHIVE_HASH.items():
        if result["reports"][k]["sha256"] != digest:
            raise ValueError("档案指纹不匹配")
    today = date.today()
    for code, fund in result["funds"].items():
        rows = fund["rows"]
        if fund["kind"] == "domestic":
            print(code, domestic(code, fund["name"], rows, today)["check"])
        else:
            print(code, rows[0]["day"], rows[-1]["day"], len(rows))
    price = {}
    gaps = []
    totals = []
    for code, quotes in result["contracts"].items():
        for r in quotes:
            if price.setdefault(r["day"], r["spot"]) != r["spot"]:
                raise ValueError("同日即期值不一致")
            if (
                not r["low"]
                <= min(r["open"], r["mark"])
                <= max(r["open"], r["mark"])
                <= r["high"]
            ):
                raise ValueError("合约采样 K 线异常")
        gap = max(
            (date.fromisoformat(b["day"]) - date.fromisoformat(a["day"])).days
            for a, b in itertools.pairwise(quotes)
        )
        if gap > 7:
            gaps.append((code, gap))
            continue
        for symbol in USD:
            cfg = Settings(
                contract=code,
                fund=symbol,
                start=quotes[0]["day"],
                end=quotes[-1]["day"],
                usd=200000,
                funding=2.2,
                fee=30,
                slip=2,
                margin=30000,
                reserve=65000,
                delay=45,
                trigger=-150,
            )
            batch = simulate(cfg, result, today)
            for strategy in batch["strategies"]:
                trades = strategy["records"]
                fills = [t["fill"] for t in trades if t["fill"] is not None]
                gross = (
                    (fills[0] - fills[-1]) * 100000 * strategy["lots"] if fills else 0
                )
                cash = batch["ledger"][-1]["cash"]
                diff = abs(
                    cash + gross - 2 * cfg.fee * strategy["lots"] - strategy["pnl"]
                )
                if diff > 0.005:
                    raise ValueError("盯市损益无法对账")
                totals.append(diff)
    if not totals:
        raise ValueError("缺少可回测窗口")
    print(
        "即期日期",
        min(price),
        max(price),
        len(price),
        "合约",
        len(result["contracts"]),
        "排除",
        gaps,
    )
    print("逐策略对账", len(totals), "最大绝对误差 CNH", max(totals))
    return price


def compare(price):
    targets = sorted(price)[-10:]

    def spot(d):
        return fetch("fx", date.today(), date.fromisoformat(d))

    diffs = []
    with ThreadPoolExecutor(3) as pool:
        for d, (out, info) in zip(targets, pool.map(spot, targets), strict=True):
            if not out:
                print(d, info.get("error"))
                continue
            ref = out[d][0]
            diffs.append(abs(price[d] / ref - 1) * 10000)
            print(d, f"{price[d]:.6f}", f"{ref:.6f}", f"{diffs[-1]:.2f} bp")
    if not diffs:
        raise ValueError("没有可用的不同来源对照")
    print(
        "跨源参考价差异，时点可能不同",
        len(diffs),
        "平均",
        mean(diffs),
        "最大",
        max(diffs),
        "bp",
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--snapshot", type=int)
    parser.add_argument("--compare-spot", action="store_true")
    args = parser.parse_args()
    snapshot = store.market(args.snapshot)
    if not snapshot or not snapshot.get("research"):
        raise SystemExit("需要先运行 python -m server.sync")
    prices = check(snapshot)
    if args.compare_spot:
        compare(prices)
