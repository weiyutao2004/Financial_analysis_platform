"""Compare fixed-term CNY cash investments over rolling, potentially overlapping periods."""

from bisect import bisect_right
from collections import Counter
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from statistics import mean, median
from typing import Literal

import QuantLib as ql
from pydantic import Field

from .analytics import Input
from .backtest import Files, imports, records
from .research import MIRROR, day, number

ONE = timedelta(days=1)
TENORS = (7, 30, 60, 90, 180, 365)


class Settings(Input):
    principal: float = Field(default=100000, ge=1, le=1e10)
    term: int = Field(default=30, ge=1, le=3650, strict=True)
    start: date | None = None
    end: date | None = None
    interval: Literal["daily", "weekly", "monthly"] = "daily"
    roll: Literal["next", "skip"] = "next"
    local: str = Field(default="000198", max_length=40)
    foreign: str = Field(default="VMFXX", max_length=40)
    mode: Literal["fund", "cash", "fixed"] = "fund"
    annual: float = Field(default=3, ge=-5, le=50)
    spread: float = Field(default=5, ge=0, le=500)
    fee: float = Field(default=0, ge=0, le=1e6)
    source: Literal["h10", "boc", "csv"] = "h10"
    quotes: str = Field(default="", max_length=250000)
    local_csv: str = Field(default="", max_length=250000)
    usd_csv: str = Field(default="", max_length=250000)


def imported_prices(text, today):
    # Reference files model a spread. Bank quotes already include it.
    reference = text.lstrip("\ufeff").splitlines()[:1] == ["date,reference"]
    rows = records(text, ["date", "reference"] if reference else ["date", "bid", "ask"])
    result = {}
    for row in rows:
        d = row["date"]
        day(d, today)
        if d in result:
            raise ValueError("汇率文件有重复日期")
        if reference:
            result[d] = number(row["reference"], 4, 12)
        else:
            bid, ask = number(row["bid"], 4, 12), number(row["ask"], 4, 12)
            if bid > ask or ask / bid > 1.1:
                raise ValueError("银行买入价须不高于卖出价，且价差不能超过 10%")
            result[d] = [bid, ask]
    return result, reference


def prices(cfg, series, today):
    ref = cfg.source == "h10"
    if cfg.source == "csv":
        raw, ref = imported_prices(cfg.quotes, today)
    else:
        raw = series.get(cfg.source, {})
    if len(raw) < 2:
        raise ValueError("当前快照的在岸报价不足，请刷新数据、切换参考价或导入 CSV")
    result = {}
    for d, x in raw.items():
        if ref:
            spread = cfg.spread / 10000
            bid, ask = x * (1 - spread), x * (1 + spread)
        else:
            bid, ask = x
        result[date.fromisoformat(d)] = (bid, ask, (bid + ask) / 2)
    return result, ref


def select_fund(key, ccy, text, funds, series, today):
    if key == "file":
        if not text:
            raise ValueError("请选择基金收益文件")
        product = next(iter(imports(Files(income=text), today)["funds"].values()))
    else:
        product = funds.get(key)
    if ccy == "CNY" and key in MIRROR and series.get(key):
        # Use only validated history. Newer observations come from the current snapshot.
        merged = {d: {"day": d, "income": v} for d, v in series[key].items()}
        if product:
            merged.update({r["day"]: r for r in product["rows"]})
        product = {
            "name": MIRROR[key],
            "kind": "domestic",
            "currency": "CNY",
            "rows": [merged[d] for d in sorted(merged)],
        }
    if not product or product["currency"] != ccy:
        raise ValueError(f"请提供 {ccy} 货币基金数据，不能混用在岸与离岸人民币")
    return product


def trading_day(d, china, us):
    q = ql.Date(d.day, d.month, d.year)
    return china.isBusinessDay(q) and (us is None or us.isBusinessDay(q))


def eligible_days(first, last, us_holidays):
    china = ql.China(ql.China.SSE)
    us = ql.UnitedStates(ql.UnitedStates.FederalReserve) if us_holidays else None
    return [d for d in calendar_days(first, last) if trading_day(d, china, us)]


def calendar_days(first, last):
    return (first + timedelta(days=i) for i in range((last - first).days + 1))


def starts(calendar, cfg, quotes):
    seen = set()
    for d in calendar:
        if (cfg.start and d < cfg.start) or (cfg.end and d > cfg.end):
            continue
        if cfg.interval != "daily":
            # Choose only by information available at entry, never by the exit outcome.
            period = (
                d.isocalendar()[:2] if cfg.interval == "weekly" else (d.year, d.month)
            )
            if period in seen or d not in quotes:
                continue
            seen.add(period)
        yield d


def index_return(product, first, last):
    """Precompute wealth and missing-day counts. Never forward-fill missing fund income."""
    data = {date.fromisoformat(r["day"]): r for r in product["rows"]}
    if product["kind"] == "etf":

        def etf_value(a, b):
            if a not in data or b not in data:
                return None
            return data[b]["index"] / data[a]["index"]

        return etf_value
    dates = sorted(data)
    index = {first: 1.0}
    missing = {first: 0}
    for d in calendar_days(first + ONE, last):
        if product["kind"] == "rate":
            # Same two-day publication lag as the futures simulator.
            t = d - ONE
            i = bisect_right(dates, t - 2 * ONE) - 1
            gain = (
                data[dates[i]]["rate"] / 36500
                if i >= 0 and (t - dates[i]).days <= 8
                else None
            )
        else:
            gain = data[d]["income"] / 10000 if d in data else None
        index[d] = index[d - ONE] * (1 + (gain or 0))
        missing[d] = missing[d - ONE] + (gain is None)

    def value(a, b):
        if missing[b] != missing[a]:
            return None
        return index[b] / index[a]

    return value


def fund_lines(calendar, local, foreign, local_return, usd_return, cfg):
    """Same-day observations for context, and native-currency returns using the backtest rules."""

    def rates(product):
        return {r["day"]: r["rate"] for r in product["rows"] if "rate" in r}

    cny = rates(local)
    usd = rates(foreign) if foreign else {}
    fixed = cfg.annual if cfg.mode == "fixed" else 0
    annual = [
        [cny.get(d.isoformat()), usd.get(d.isoformat()) if foreign else fixed]
        for d in calendar
    ]

    # Start both curves on the same date, including for ETFs missing a close.
    base = next((d for d in calendar if usd_return(d, d) is not None), None)

    def cumulative(fn, d):
        if base is None or d < base:
            return None
        factor = fn(base, d)
        return None if factor is None else (factor - 1) * 100

    return {
        "annual": annual
        if any(a is not None and b is not None for a, b in annual)
        else None,
        "base": base.isoformat() if base else None,
        "cumulative": [
            [cumulative(local_return, d), cumulative(usd_return, d)] for d in calendar
        ],
    }


def money(x):
    return float(Decimal(str(x)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def settle(cfg, entry, exit_quote, local_factor, foreign_factor):
    _, ask, mid0 = entry
    bid, _, mid1 = exit_quote
    usd = (cfg.principal - cfg.fee) / ask
    end_usd = usd * foreign_factor
    local = money(cfg.principal * local_factor)
    final = money(end_usd * bid - cfg.fee)
    delta = money(final - local)
    fx = cfg.principal * (mid1 / mid0 - 1)
    cost = cfg.principal + fx - (usd * bid - cfg.fee)
    return {
        "entry": ask,
        "exit": bid,
        "local": local,
        "final": final,
        "profit": money(final - cfg.principal),
        "delta": delta,
        "pct": 100 * delta / cfg.principal,
        "usd": usd,
        "endUsd": end_usd,
        "fx": money(fx),
        "cost": money(cost),
        "income": money((end_usd - usd) * bid),
        "breakeven": (local + cfg.fee) / end_usd,
    }


def statistics(rows):
    counts = Counter(r["status"] for r in rows)
    valid = [r for r in rows if r["status"] == "ok"]
    changes = [r["delta"] for r in valid]
    wins = [x for x in changes if x > 0]
    losses = [x for x in changes if x < 0]
    return {
        "total": len(rows),
        "counts": dict(counts),
        "count": len(valid),
        "wins": len(wins),
        "losses": len(losses),
        "ties": changes.count(0),
        "winRate": len(wins) * 100 / len(valid) if valid else None,
        "mean": mean(changes) if valid else None,
        "median": median(changes) if valid else None,
        "meanWin": mean(wins) if wins else None,
        "meanLoss": mean(losses) if losses else None,
        "best": max(valid, key=lambda r: r["delta"]) if valid else None,
        "worst": min(valid, key=lambda r: r["delta"]) if valid else None,
    }


def simulate(cfg, snapshot, today):
    if cfg.fee * 2 >= cfg.principal:
        raise ValueError("双向固定手续费须小于投入本金")
    if cfg.start and cfg.end and cfg.start > cfg.end:
        raise ValueError("买入起日不能晚于买入止日")
    series = snapshot.get("onshore", {}).get("series", {})
    funds = snapshot.get("research", {}).get("funds", {})
    quotes, ref = prices(cfg, series, today)
    local = select_fund(cfg.local, "CNY", cfg.local_csv, funds, series, today)
    first = max(min(quotes), date.fromisoformat(local["rows"][0]["day"]))
    last = min(max(quotes), date.fromisoformat(local["rows"][-1]["day"]), today)
    foreign = None
    if cfg.mode == "fund":
        foreign = select_fund(cfg.foreign, "USD", cfg.usd_csv, funds, series, today)
        rates = foreign["kind"] == "rate"
        first = max(
            first,
            date.fromisoformat(foreign["rows"][0]["day"])
            + (2 * ONE if rates else timedelta(0)),
        )
        last = min(
            last,
            date.fromisoformat(foreign["rows"][-1]["day"])
            + (9 * ONE if rates else timedelta(0)),
        )
    if first >= last:
        raise ValueError("汇率与所选基金没有足够的共同日期")
    if (last - first).days > 12000 or first.year < 1902 or last.year > 2198:
        raise ValueError("请将共同历史限制在 12000 天以内")
    calendar = eligible_days(first, last, cfg.source == "h10")
    selected = list(starts(calendar, cfg, quotes))
    if not selected:
        raise ValueError("所选买入日期没有共同交易日")
    local_return = index_return(local, first, last)
    if foreign:
        usd_return = index_return(foreign, first, last)
    else:
        rate = cfg.annual if cfg.mode == "fixed" else 0

        def usd_return(a, b):
            return 1 + rate * (b - a).days / 36500

    def measure(start, term):
        target = start + term * ONE
        row = {
            "day": start.isoformat(),
            "target": target.isoformat(),
            "mid": quotes[start][2] if start in quotes else None,
        }
        if start not in quotes:
            return row | {"status": "missingEntry"}
        i = bisect_right(calendar, target - ONE)
        if i == len(calendar):
            return row | {"status": "pending"}
        end = calendar[i]
        if end != target and cfg.roll == "skip":
            return row | {"status": "closed"}
        row.update(end=end.isoformat(), days=(end - start).days)
        if end not in quotes:
            return row | {"status": "missingExit"}
        a = local_return(start, end)
        b = usd_return(start, end)
        if a is None or b is None:
            return row | {"status": "missingLocal" if a is None else "missingUsd"}
        return row | {"status": "ok"} | settle(cfg, quotes[start], quotes[end], a, b)

    # Fixed 0.05 CNY buckets use the acquisition price, not the future P&L.
    def group(ask):
        return int(round(ask, 9) * 100 + 1e-7) // 5

    buckets = sorted({group(quotes[d][1]) for d in selected if d in quotes})

    comparisons = []
    for term in sorted({*TENORS, cfg.term}):
        rows = [measure(d, term) for d in selected]
        summary = statistics(rows)
        if term == cfg.term:
            details = rows
            main = summary
        bins = {}
        for r in rows:
            if r["status"] == "ok":
                bins.setdefault(group(r["entry"]), []).append(r["delta"])
        comparisons.append(
            {
                "term": term,
                **{k: summary[k] for k in ("count", "winRate", "mean", "median")},
                "bins": [
                    {"n": len(bins[k]), "average": mean(bins[k])} if k in bins else None
                    for k in buckets
                ],
            }
        )
    return {
        "first": first.isoformat(),
        "last": last.isoformat(),
        "reference": ref,
        "localName": local["name"],
        "foreignName": foreign["name"] if foreign else None,
        "kind": foreign["kind"] if foreign else cfg.mode,
        "stats": main,
        "rows": details,
        "fundLines": fund_lines(
            calendar, local, foreign, local_return, usd_return, cfg
        ),
        "line": [
            [d.isoformat(), quotes[d][2] if d in quotes else None] for d in calendar
        ],
        "terms": comparisons,
        "buckets": [k / 20 for k in buckets],
    }
