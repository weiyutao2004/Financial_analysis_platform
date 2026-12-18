"""Recalculate default USD/CNY windows day by day, without the simulator's return indexes."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from statistics import mean

from . import spot, store
from .market import fx_url
from .research import fetch_source, number


def cents(amount):
    return amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def check(snapshot):
    series = snapshot["onshore"]["series"]
    funds = snapshot["research"]["funds"]
    quotes = series.get("h10", {})
    local = series.get("000198", {}) | {
        r["day"]: r["income"] for r in funds.get("000198", {}).get("rows", [])
    }
    rates = {r["day"]: r["rate"] for r in funds.get("VMFXX", {}).get("rows", [])}
    if not quotes or not local or not rates:
        raise ValueError("快照缺少 H.10、余额宝或 VMFXX 数据")
    today = date.fromisoformat(snapshot["asof"][:10])
    result = spot.simulate(spot.Settings(), snapshot, today)
    changes = []
    for row in result["rows"]:
        if row["status"] != "ok":
            continue
        day = date.fromisoformat(row["day"])
        local_value = Decimal(100000)
        usd = local_value / Decimal(str(quotes[row["day"]])) / Decimal("1.0005")
        while day < date.fromisoformat(row["end"]):
            for lag in range(2, 9):
                key = str(day - timedelta(days=lag))
                if key in rates:
                    usd *= 1 + Decimal(str(rates[key])) / 36500
                    break
            else:
                raise ValueError(f"{day} 美元年化超出有效期")
            day += timedelta(days=1)
            local_value *= 1 + Decimal(str(local[str(day)])) / 10000
        returned = cents(usd * Decimal(str(quotes[str(day)])) * Decimal("0.9995"))
        diff = returned - cents(local_value)
        if (float(returned), float(cents(local_value)), float(diff)) != (
            row["final"],
            row["local"],
            row["delta"],
        ):
            raise ValueError(f"{row['day']} 到期金额无法对账")
        changes.append(diff)
    if not changes:
        raise ValueError("缺少完整的 30 天窗口")
    print(
        result["first"],
        result["last"],
        "30 天逐笔对账",
        result["stats"]["counts"],
        "跑赢",
        sum(x > 0 for x in changes),
        "平均超额收益 CNY",
        cents(mean(changes)),
    )
    return {d: price for d, price in result["line"] if price is not None}


def compare(quotes, n):
    def reference(day):
        url = fx_url("fx", date.fromisoformat(day))
        raw, _, error = fetch_source("cny_ref", {"cny_ref": ("USD/CNY", url)}, 100_000)
        if error:
            return None, error
        try:
            obj = json.loads(raw)
            if obj["date"] != day:
                raise ValueError("日期不符")
            return number(obj["usd"]["cny"], 4, 12), ""
        except (ValueError, TypeError, KeyError) as exc:
            return None, str(exc)

    dates = sorted(quotes)[-n:]
    diffs = {}
    with ThreadPoolExecutor(3) as pool:
        for day, (price, error) in zip(dates, pool.map(reference, dates), strict=True):
            if price is None:
                print(day, error)
                continue
            diffs[day] = abs(quotes[day] / price - 1) * 10000
    if not diffs:
        raise ValueError("未取得可比较的同日参考价")
    print(
        "H.10 与 currency-api 的同日差异（bp）",
        len(diffs),
        "平均",
        round(mean(diffs.values()), 2),
        "最大",
        round(max(diffs.values()), 2),
        max(diffs, key=diffs.get),
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--snapshot", type=int)
    parser.add_argument(
        "--compare",
        type=int,
        default=0,
        help="另取最近 1 至 100 个共同报价日的外部参考价",
    )
    args = parser.parse_args()
    if not 0 <= args.compare <= 100:
        parser.error("对照天数须在 0–100 之间")
    snapshot = store.market(args.snapshot)
    if not snapshot or not snapshot.get("onshore"):
        raise SystemExit("需要先运行 python -m server.sync")
    try:
        prices = check(snapshot)
        if args.compare:
            compare(prices, args.compare)
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc
