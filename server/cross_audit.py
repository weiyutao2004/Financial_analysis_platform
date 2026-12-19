"""Reconcile benchmark mirrors and round trips directly against the selected snapshot."""

from datetime import date
from decimal import ROUND_HALF_UP
from decimal import Decimal as D
from itertools import permutations

from . import spot, store
from .onshore import CURRENCIES


def check_curves(market):
    credit = market["credit"]
    for name, key in (("国债", "cn"), ("国开债", "cdb")):
        values = credit["series"][name]
        ref = market["series"][key]
        dates = values.keys() & ref.keys()
        if not dates:
            raise ValueError(name + " 缺少同日对照")
        error = max(
            abs(values[d][i] - ref[d][market["tenors"].index(t)]) * 100
            for d in dates
            for i, t in enumerate(credit["tenors"])
        )
        print(name, "重合日期", len(dates), "最大偏差 bp", round(error, 5))
        if error > 0.010001:
            raise ValueError(name + " 不同副本偏差超过 0.01 bp")
    curves = credit["series"]
    dates = set.intersection(
        *(set(curves[k]) for k in ["国债", "国开债", "AAA", "AA", "A"])
    )
    if not dates:
        raise ValueError("缺少共同信用曲线")
    print("企业债三档共同日期", len(dates), min(dates), max(dates))
    return len(dates)


def check_fx(market):
    today = date.fromisoformat(market["asof"][:10])
    series = market["onshore"]["series"]

    def quote(currency, day):
        if currency == "USD":
            return D(1)
        prices = series["h10" if currency == "CNY" else currency]
        return D(str(prices[day]))

    def cash(v):
        return v.quantize(D("0.01"), rounding=ROUND_HALF_UP)

    n = 0
    count = 0
    for a, b in permutations(sorted(CURRENCIES), 2):
        for funding in ("own", "loan"):
            cfg = spot.Settings(
                origin=a,
                target=b,
                local_mode="fixed",
                mode="fixed",
                local_annual=4,
                annual=2,
                borrow_annual=4.5,
                funding=funding,
                fee=1,
                spread=5,
                term=30,
                allocation=75,
                interval="monthly",
            )
            report = spot.simulate(cfg, market, today)
            if not report["stats"]["count"]:
                raise ValueError(f"{a} → {b} 缺少完整窗口")
            n += 1
            for row in report["rows"]:
                if row["status"] != "ok":
                    continue
                enter, end = row["day"], row["end"]
                days = D((date.fromisoformat(end) - date.fromisoformat(enter)).days)
                purchased = D(74999) * quote(b, enter) / quote(a, enter) / D("1.0005")
                sold = (
                    purchased
                    * (1 + 2 * days / 36500)
                    * quote(a, end)
                    / quote(b, end)
                    * D("0.9995")
                )
                local = cash(
                    75000 * (1 + days * D("4.5" if funding == "loan" else "4") / 36500)
                )
                final = cash(sold - 1)
                if [float(v) for v in (local, final, final - local)] != [
                    row[k] for k in ("local", "final", "delta")
                ]:
                    raise ValueError(f"{a} → {b} {funding} {enter} 无法对账")
                count += 1
    print(n, "组资金方向与计息模式，逐笔核对", count, "个完整月度窗口")
    return count


if __name__ == "__main__":
    data = store.market()
    if not data or "credit" not in data:
        raise SystemExit("请先采集多市场快照")
    check_curves(data)
    check_fx(data)
