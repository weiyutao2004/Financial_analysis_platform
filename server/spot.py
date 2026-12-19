"""Compare fixed-term cross-currency investments over rolling, potentially overlapping periods."""

from bisect import bisect_right
from collections import Counter
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from math import floor, log10
from statistics import mean, median
from typing import Literal

import QuantLib as ql
from pydantic import Field

from . import benchmarks, fund_rates
from .analytics import Input
from .backtest import Files, imports, records
from .onshore import CURRENCIES, domestic_history, exchange_rates
from .research import day, number

ONE = timedelta(days=1)
TENORS = (7, 30, 60, 90, 180, 365)
# Inclusive age in days for an observation usable at the start of an accrual day.
RATE_AGES = {
    "rate": (2, 8),
    "policy": (0, benchmarks.MAX_AGE),
    "sora": (0, benchmarks.MAX_AGE),
}


class Settings(Input):
    origin: str = Field(default="CNY", max_length=3)
    target: str = Field(default="USD", max_length=3)
    funding: Literal["own", "loan"] = "own"
    allocation: float = Field(default=100, gt=0, le=100)
    local_mode: Literal["fund", "benchmark", "cash", "fixed"] = "fund"
    local_annual: float = Field(default=0, ge=-5, le=50)
    borrow_annual: float = Field(default=4.5, ge=-5, le=50)
    principal: float = Field(default=100000, ge=1, le=1e10)
    term: int = Field(default=30, ge=1, le=3650, strict=True)
    start: date | None = None
    end: date | None = None
    interval: Literal["daily", "weekly", "monthly"] = "daily"
    roll: Literal["next", "skip"] = "next"
    local: str = Field(default="000198", max_length=40)
    foreign: str = Field(default="VMFXX", max_length=40)
    mode: Literal["fund", "benchmark", "cash", "fixed"] = "fund"
    annual: float = Field(default=3, ge=-5, le=50)
    spread: float = Field(default=5, ge=0, le=500)
    fee: float = Field(default=0, ge=0, le=1e6)
    source: Literal["h10", "boc", "csv"] = "h10"
    quotes: str = Field(default="", max_length=250000)
    local_csv: str = Field(default="", max_length=250000)
    target_csv: str = Field(default="", max_length=250000)
    usd_csv: str = Field(default="", max_length=250000)


def imported_prices(text, today, origin="CNY", target="USD"):
    # The old USD/CNY template remains valid. Prices are always per unit of target.
    low, high = (4, 12) if (origin, target) == ("CNY", "USD") else (0.0001, 10000)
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
            result[d] = number(row["reference"], low, high)
        else:
            bid, ask = number(row["bid"], low, high), number(row["ask"], low, high)
            if bid > ask or ask / bid > 1.1:
                raise ValueError("银行买入价须不高于卖出价，且价差不能超过 10%")
            result[d] = [bid, ask]
    return result, reference


def prices(cfg, series, today):
    ref = cfg.source == "h10"
    if cfg.source == "csv":
        raw, ref = imported_prices(cfg.quotes, today, cfg.origin, cfg.target)
    elif ref:
        raw = exchange_rates(series, cfg.origin, cfg.target)
    elif (cfg.origin, cfg.target) != ("CNY", "USD"):
        raise ValueError("中行现汇仅适用于 CNY 换 USD")
    else:
        raw = series.get(cfg.source, {})
    if len(raw) < 2:
        label = (
            "在岸"
            if (cfg.origin, cfg.target) == ("CNY", "USD")
            else f"{cfg.target}/{cfg.origin} 同日"
        )
        raise ValueError(f"当前快照的{label}报价不足，请刷新数据、切换参考价或导入 CSV")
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
    elif ccy == "CNY":
        product = domestic_history(key, funds, series)
    else:
        product = funds.get(key)
    if not product or product["currency"] != ccy or not product["rows"]:
        raise ValueError(f"请提供 {ccy} 货币基金数据，请检查份额币种")
    return product


CALENDARS = {
    "USD": lambda: ql.UnitedStates(ql.UnitedStates.FederalReserve),
    "CNY": ql.China,
    "EUR": ql.TARGET,
    "GBP": ql.UnitedKingdom,
    "JPY": ql.Japan,
    "CHF": ql.Switzerland,
    "CAD": ql.Canada,
    "AUD": ql.Australia,
    "NZD": ql.NewZealand,
    "NOK": ql.Norway,
    "SEK": ql.Sweden,
    "HKD": ql.HongKong,
    "SGD": ql.Singapore,
}


def eligible_days(first, last, cfg):
    currencies = {cfg.origin, cfg.target}
    if cfg.source == "h10":
        currencies.add("USD")
    elif currencies == {"CNY", "USD"}:
        # Preserve the onshore-bank calendar for actual bank quotes.
        currencies.remove("USD")
    calendars = [CALENDARS[c]() for c in currencies]
    result = []
    for d in calendar_days(first, last):
        q = ql.Date(d.day, d.month, d.year)
        if all(cal.isBusinessDay(q) for cal in calendars):
            result.append(d)
    return result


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


def annual_lookup(product, *, dated=False):
    # A benchmark is keyed by effective day (SORA by publication day). US
    # MMF yields keep the conservative two-day lag used by the futures desk.
    rates = {
        date.fromisoformat(r["day"]): r["rate"]
        for r in product["rows"]
        if r.get("rate") is not None
    }
    dates = sorted(rates)
    lag, limit = RATE_AGES[product["kind"]]

    def lookup(start):
        i = bisect_right(dates, start - lag * ONE) - 1
        if i < 0 or (start - dates[i]).days > limit:
            return None
        value = rates[dates[i]]
        return (dates[i].isoformat(), value) if dated else value

    return lookup


def index_return(product, first, last):
    """Precompute wealth and missing-day counts. Never forward-fill missing fund income."""
    data = {date.fromisoformat(r["day"]): r for r in product["rows"]}
    if product["kind"] in ("etf", "nav"):
        data = {d: r for d, r in data.items() if r.get("index") is not None}

        def etf_value(a, b):
            if a not in data or b not in data:
                return None
            return data[b]["index"] / data[a]["index"]

        return etf_value
    lookup = annual_lookup(product) if product["kind"] in RATE_AGES else None
    index = {first: 1.0}
    missing = {first: 0}
    for d in calendar_days(first + ONE, last):
        if lookup is not None:
            rate = lookup(d - ONE)
            gain = rate / 36500 if rate is not None else None
        else:
            income = data.get(d, {}).get("income")
            gain = income / 10000 if income is not None else None
        # A gap starts a new segment. A return may never cross segments.
        if gain is None:
            index[d] = 1.0
            missing[d] = missing[d - ONE] + 1
        else:
            index[d] = index[d - ONE] * (1 + gain)
            missing[d] = missing[d - ONE]

    def value(a, b):
        if missing[b] != missing[a]:
            return None
        return index[b] / index[a]

    return value


def display_leg(calendar, code, product, raw, kind, alternatives):
    """Read the first accrual's basis independently of the descriptive chart."""
    if product and kind in fund_rates.FUND_KINDS:
        points = fund_rates.curve(code, product, alternatives)
    else:
        points = {day: (value, kind) for day, value in raw.items() if value is not None}

    if kind in RATE_AGES:
        lookup = annual_lookup(product, dated=True)
        basis = [lookup(d) for d in calendar]
    elif kind in ("domestic", "income"):
        income = {r["day"]: r.get("income") for r in product["rows"]}
        basis = [
            (key, income[key]) if income.get(key := str(d + ONE)) is not None else None
            for d in calendar
        ]
    else:
        basis = [None] * len(calendar)
    return [points.get(str(d), (None, None)) for d in calendar], basis


def fund_lines(
    calendar, local, foreign, local_return, target_return, cfg, alternatives=None
):
    """Keep original observations, chart-only rates and settlement inputs separate."""

    def rates(product, fixed):
        if not product:
            return {str(d): fixed for d in calendar}
        if product["kind"] in ("policy", "sora"):
            lookup = annual_lookup(product)
            return {str(d): lookup(d) for d in calendar}
        return {
            r["day"]: r["rate"] for r in product["rows"] if r.get("rate") is not None
        }

    cost = (
        cfg.borrow_annual
        if cfg.funding == "loan"
        else cfg.local_annual
        if cfg.local_mode == "fixed"
        else 0
    )
    a = rates(local, cost)
    b = rates(foreign, cfg.annual if cfg.mode == "fixed" else 0)
    annual = [[a.get(str(d)), b.get(str(d))] for d in calendar]
    left, local_basis = display_leg(
        calendar,
        cfg.local,
        local,
        a,
        local["kind"] if local else "loan" if cfg.funding == "loan" else cfg.local_mode,
        alternatives,
    )
    right, target_basis = display_leg(
        calendar,
        cfg.foreign,
        foreign,
        b,
        foreign["kind"] if foreign else cfg.mode,
        alternatives,
    )
    display = [[x[0], y[0]] for x, y in zip(left, right, strict=True)]
    base = next(
        (
            d
            for d in calendar
            if local_return(d, d) is not None and target_return(d, d) is not None
        ),
        None,
    )

    def cumulative(fn, d):
        if base is None or d < base:
            return None
        factor = fn(base, d)
        return None if factor is None else (factor - 1) * 100

    return {
        "displayAnnual": display if any(None not in pair for pair in display) else None,
        "sources": [[x[1], y[1]] for x, y in zip(left, right, strict=True)],
        "basis": list(zip(local_basis, target_basis, strict=True)),
        "annual": annual
        if any(a is not None and b is not None for a, b in annual)
        else None,
        "base": base.isoformat() if base else None,
        "cumulative": [
            [cumulative(local_return, d), cumulative(target_return, d)]
            for d in calendar
        ],
    }


def money(x):
    return float(Decimal(str(x)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def settle(cfg, entry, exit_quote, local_factor, foreign_factor):
    _, ask, mid0 = entry
    bid, _, mid1 = exit_quote
    acquired = (cfg.principal - cfg.fee) / ask
    matured = acquired * foreign_factor
    local = money(cfg.principal * local_factor)
    final = money(matured * bid - cfg.fee)
    delta = money(final - local)
    fx = cfg.principal * (mid1 / mid0 - 1)
    cost = cfg.principal + fx - (acquired * bid - cfg.fee)
    return {
        "entry": ask,
        "exit": bid,
        "local": local,
        "final": final,
        "profit": money(final - cfg.principal),
        "delta": delta,
        "pct": 100 * delta / cfg.principal,
        "acquired": acquired,
        "matured": matured,
        # Legacy response names for USD/CNY clients.
        **({"usd": acquired, "endUsd": matured} if cfg.target == "USD" else {}),
        "fx": money(fx),
        "cost": money(cost),
        "income": money((matured - acquired) * bid),
        "breakeven": (local + cfg.fee) / matured,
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
    if (
        cfg.origin not in CURRENCIES
        or cfg.target not in CURRENCIES
        or cfg.origin == cfg.target
    ):
        raise ValueError("请选择两个不同的受支持币种，CNH 仅用于离岸研究")
    if cfg.usd_csv and (cfg.target != "USD" or cfg.target_csv):
        raise ValueError("旧美元文件仅适用于 USD 且不能重复导入")
    principal = (
        money(cfg.principal * cfg.allocation / 100)
        if cfg.allocation < 100
        else cfg.principal
    )
    cfg = cfg.model_copy(update={"principal": principal})
    if cfg.fee * 2 >= cfg.principal:
        raise ValueError("双向固定手续费须小于投入本金")
    if cfg.start and cfg.end and cfg.start > cfg.end:
        raise ValueError("买入起日不能晚于买入止日")
    series = snapshot.get("onshore", {}).get("series", {})
    funds = snapshot.get("research", {}).get("funds", {})
    quotes, ref = prices(cfg, series, today)
    loan = cfg.funding == "loan"

    def holding(mode, code, currency, text):
        if mode == "benchmark":
            if text:
                raise ValueError("基准利率与基金文件不可同时使用")
            return benchmarks.product(snapshot, currency)
        if mode == "fund":
            return select_fund(code, currency, text, funds, series, today)
        return None

    local = (
        None if loan else holding(cfg.local_mode, cfg.local, cfg.origin, cfg.local_csv)
    )
    foreign = holding(cfg.mode, cfg.foreign, cfg.target, cfg.target_csv or cfg.usd_csv)
    first, last = min(quotes), min(max(quotes), today)
    for product in (local, foreign):
        if not product:
            continue
        # An observation usable at the start of the final accrual day
        # supports settlement on the following day.
        lag, extension = 0, 0
        if product["kind"] in RATE_AGES:
            lag, limit = RATE_AGES[product["kind"]]
            extension = limit + 1
        first = max(
            first,
            date.fromisoformat(product["rows"][0]["day"]) + lag * ONE,
        )
        last = min(
            last,
            date.fromisoformat(product["rows"][-1]["day"]) + extension * ONE,
        )
    if first >= last:
        raise ValueError("汇率与所选收益数据没有足够的共同日期")
    if (last - first).days > 12000 or first.year < 1902 or last.year > 2198:
        raise ValueError("请将共同历史限制在 12000 天以内")
    calendar = eligible_days(first, last, cfg)
    selected = list(starts(calendar, cfg, quotes))
    if not selected:
        raise ValueError("所选买入日期没有共同交易日")

    def growth(product, annual):
        if product:
            return index_return(product, first, last)
        return lambda a, b: 1 + annual * (b - a).days / 36500

    local_interest = (
        cfg.borrow_annual
        if loan
        else cfg.local_annual
        if cfg.local_mode == "fixed"
        else 0
    )
    local_return = growth(local, local_interest)
    target_return = growth(foreign, cfg.annual if cfg.mode == "fixed" else 0)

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
        b = target_return(start, end)
        if a is None or b is None:
            return row | {
                "status": "missingLocal"
                if a is None
                else "missingUsd"
                if cfg.target == "USD"
                else "missingTarget"
            }
        return row | {"status": "ok"} | settle(cfg, quotes[start], quotes[end], a, b)

    # Preserve USD/CNY buckets and scale all other axes to the quotation unit.
    step = (
        0.05
        if (cfg.origin, cfg.target) == ("CNY", "USD")
        else 10 ** (floor(log10(median(v[1] for v in quotes.values()))) - 2)
    )

    def group(ask):
        return floor(ask / step + 1e-8)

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
        "origin": cfg.origin,
        "target": cfg.target,
        "funding": cfg.funding,
        "invested": cfg.principal,
        "localKind": "loan" if loan else local["kind"] if local else cfg.local_mode,
        "localName": local["name"]
        if local
        else cfg.origin
        + (" 借款" if loan else " 定息" if cfg.local_mode == "fixed" else " 现金"),
        "foreignName": foreign["name"] if foreign else None,
        "kind": foreign["kind"] if foreign else cfg.mode,
        "stats": main,
        "rows": details,
        "fundLines": fund_lines(
            calendar,
            local,
            foreign,
            local_return,
            target_return,
            cfg,
            snapshot.get("research", {}).get("alternateFunds"),
        ),
        "line": [
            [d.isoformat(), quotes[d][2] if d in quotes else None] for d in calendar
        ],
        "terms": comparisons,
        "step": step,
        "buckets": [round(k * step, 10) for k in buckets],
    }
