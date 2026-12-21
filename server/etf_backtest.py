"""Long-only CNY cash ledger. Close signals are executable only at a later open."""

from datetime import date
from math import floor, sqrt
from statistics import mean, stdev
from typing import Literal

from pydantic import Field

from .etf_research import Factor, Selection


class Strategy(Selection):
    versions: dict[str, int] = Field(min_length=1, max_length=10)
    rule: Literal[
        "fixed", "duration", "spread", "slope", "liquidity", "momentum", "custom"
    ] = "duration"
    weights: dict[str, float] = Field(min_length=1, max_length=8)
    benchmark: str
    defensive: str | None = None
    capital: float = Field(100000, ge=1000, le=1e10)
    lookback: int = Field(20, ge=2, le=250)
    change: int = Field(5, ge=1, le=250)
    frequency: int = Field(5, ge=1, le=250)
    factor: Factor = "G30"
    compare: Literal["below", "above", "any"] = "below"
    operator: Literal["lt", "gt"] = "lt"
    threshold: float = Field(-3, ge=-2000, le=2000)
    delay: int = Field(1, ge=1, le=60)
    stop: float = Field(5, ge=0, le=100)
    commission: float = Field(1, ge=0, le=100)
    minimum: float = Field(0, ge=0, le=100)
    slippage: float = Field(2, ge=0, le=200)
    spreadCost: float = Field(1, ge=0, le=200)
    participation: float = Field(1, gt=0, le=100)
    lot: int = Field(100, ge=1, le=10000)
    estimates: bool = False
    testFrom: date | None = None


def signal(cfg, days, i, books, curves):
    weights = {c: v / 100 for c, v in cfg.weights.items() if v > 0}
    mode = cfg.rule
    if mode == "fixed":
        return weights, None, None
    if mode in ("liquidity", "momentum"):
        if i < cfg.lookback:
            return None, None, None
        span = days[i - cfg.lookback : i + 1]

        def score(c):
            rows = books[c]
            if mode == "liquidity":
                return mean(rows[d]["a"] for d in span[1:])
            return rows[span[-1]]["total"] / rows[span[0]]["total"] - 1

        winner = max(weights, key=score)
        return {winner: sum(weights.values())}, days[i], score(winner)
    key = {"spread": "AAA-G", "slope": "Slope"}.get(mode, cfg.factor)
    j = i - cfg.delay
    if j < max(cfg.lookback - 1, cfg.change):
        return None, None, None
    d = days[j]
    values = [curves.get(k, {}).get(key) for k in days[j - cfg.lookback + 1 : j + 1]]
    prior = curves.get(days[j - cfg.change], {}).get(key)
    if None in values or prior is None:
        return None, d, None
    delta = (values[-1] - prior) * 100
    trend = values[-1] - mean(values)
    hit = delta < cfg.threshold if cfg.operator == "lt" else delta > cfg.threshold
    if cfg.compare != "any":
        hit = hit and (trend < 0 if cfg.compare == "below" else trend > 0)
    fallback = {cfg.defensive: sum(weights.values())} if cfg.defensive else {}
    return weights if hit else fallback, d, delta


class Ledger:
    def __init__(self, cfg, universe):
        self.cfg = cfg
        self.cash = self.nav = self.high = cfg.capital
        self.positions = {c: 0.0 for c in sorted(universe)}
        self.due = []
        self.orders = []
        self.fees = self.impact = self.income = self.traded = 0.0
        self.pending = None
        self.dd = 0.0
        self.limited = 0

    def open(self, d, today, prior):
        cfg = self.cfg
        # Entitlement is fixed before today's auction, including shares sold today.
        for code, qty in self.positions.items():
            b = today[code]
            amount = qty * b["dividend"]
            if amount:
                self.income += amount
                self.due.append((b.get("pay"), amount))
            self.positions[code] *= b["units"]
        self.cash += sum(v for pay, v in self.due if pay and pay <= d)
        self.due = [(pay, v) for pay, v in self.due if not pay or pay > d]
        if self.pending is not None:
            signal_day, target = self.pending
            self.pending = None
            desired = {}
            for c, qty in self.positions.items():
                b = today[c]
                reference = (prior[c]["c"] - b["dividend"]) / b["units"]
                units = (
                    floor(self.nav * target.get(c, 0) / reference / cfg.lot) * cfg.lot
                )
                desired[c] = units - qty
            # The capacity proxy is yesterday's volume. Today's volume and close are unknown.
            for c, delta in sorted(desired.items(), key=lambda item: item[1]):
                if abs(delta) < 1e-8:
                    continue
                limit = (
                    floor(
                        prior[c]["v"]
                        * cfg.participation
                        / 100
                        * today[c]["units"]
                        / cfg.lot
                    )
                    * cfg.lot
                )
                size = min(abs(delta), limit)
                if size < abs(delta):
                    self.limited += 1
                raw = today[c]["o"]
                sign = 1 if delta > 0 else -1
                price = raw * (1 + sign * (cfg.slippage + cfg.spreadCost / 2) / 10000)
                if sign > 0:
                    budget = min(
                        self.cash - cfg.minimum,
                        self.cash / (1 + cfg.commission / 10000),
                    )
                    size = min(size, floor(budget / price / cfg.lot) * cfg.lot)
                if size <= 0:
                    continue
                money = size * price
                fee = max(cfg.minimum, money * cfg.commission / 10000)
                if self.cash - sign * money - fee < -1e-6:
                    continue
                cost = abs(price - raw) * size
                self.traded += money
                self.cash -= sign * money + fee
                self.fees += fee
                self.impact += cost
                self.positions[c] += sign * size
                self.orders.append(
                    {
                        "signal": signal_day,
                        "d": d,
                        "code": c,
                        "qty": sign * size,
                        "open": raw,
                        "price": price,
                        "fee": fee,
                        "impact": cost,
                    }
                )
        self.nav = (
            self.cash
            + sum(v for _, v in self.due)
            + sum(q * today[c]["c"] for c, q in self.positions.items())
        )
        self.high = max(self.high, self.nav)
        self.dd = self.nav / self.high - 1


def perf(series, capital, days):
    first, last = map(date.fromisoformat, [days[0], days[-1]])
    n = (last - first).days
    gain = series[-1] / capital - 1
    annual = (1 + gain) ** (365 / n) - 1 if n >= 30 else None
    changes = []
    high = prior = capital
    worst = 0.0
    for nav in series:
        high = max(high, nav)
        worst = min(worst, nav / high - 1)
        changes.append(nav / prior - 1)
        prior = nav
    sigma = stdev(changes) if len(changes) > 1 else None
    down = sqrt(mean(min(0, v) ** 2 for v in changes))
    return {
        "gain": gain,
        "annual": annual,
        "dd": worst,
        "sharpe": mean(changes) / sigma * sqrt(250) if sigma else None,
        "sortino": mean(changes) / down * sqrt(250) if down else None,
        "calmar": annual / abs(worst) if worst and annual is not None else None,
    }


def simulate(cfg, books, calendar, curves):
    universe = set(cfg.weights) | {cfg.benchmark}
    if cfg.defensive:
        universe.add(cfg.defensive)
    if (
        universe != set(books)
        or min(cfg.weights.values()) < 0
        or not 0 < sum(cfg.weights.values()) <= 100.0000001
    ):
        raise ValueError("标的、基准或目标权重无效，权重合计应大于 0 且不超过 100%")
    if not all(books.values()):
        raise ValueError("区间缺少行情")
    first = max(min(b) for b in books.values())
    last = min(max(b) for b in books.values())
    if cfg.start and str(cfg.start) < first or cfg.end and str(cfg.end) > last:
        raise ValueError(f"请使用共同区间 {first} 至 {last}")
    start = str(cfg.start or first)
    end = str(cfg.end or last)
    days = [d for d in calendar if start <= d <= end]
    if len(days) < 2:
        raise ValueError("共同交易日不足")
    if cfg.testFrom and not days[0] < str(cfg.testFrom) <= days[-1]:
        raise ValueError("检验起日应在区间内")
    live = Ledger(cfg, universe)
    bench = Ledger(cfg, universe)
    exposure = []
    series = []
    monthly = {}
    stopped = False
    blocked = estimates = 0
    signals = []
    for i, d in enumerate(days):
        today = {}
        for c in books:
            b = books[c].get(d)
            if not b:
                raise ValueError(f"{c} {d} 缺少行情，需核对停牌或补齐数据")
            if i and b["flags"]:
                if b["flags"] != ["因子推算分红"] or not cfg.estimates:
                    raise ValueError(
                        f"{c} {d} {'、'.join(b['flags'])}，需核对事件或缩短区间"
                    )
                estimates += 1
            today[c] = b
        prior = {c: rows[days[i - 1]] for c, rows in books.items()} if i else {}
        before = live.nav
        live.open(d, today, prior)
        bench.open(d, today, prior)
        if not i:
            bench.pending = (d, {cfg.benchmark: 1.0})
        if cfg.stop and live.dd <= -cfg.stop / 100:
            stopped = True
        if stopped or i % cfg.frequency == 0:
            target, known, value = (
                ({}, None, None) if stopped else signal(cfg, days, i, books, curves)
            )
            if target is not None:
                live.pending = (d, target)
            else:
                blocked += 1
            signals.append(
                {
                    "d": d,
                    "known": known,
                    "value": value,
                    "target": target,
                    "stopped": stopped,
                }
            )
        monthly[d[:7]] = monthly.get(d[:7], 1.0) * live.nav / before
        # Realized, trailing risk statistic, never read by signal().
        duration = None
        rate = curves.get(d, {}).get("G10")
        old = curves.get(days[i - 1], {}).get("G10") if i else None
        if rate is None or old is None:
            exposure.clear()
        else:
            exposure.append(((rate - old) * 100, (live.nav / before - 1) * 1e4))
            if len(exposure) >= 60:
                x, y = zip(*exposure[-60:])
                mu = mean(x)
                denominator = sum((v - mu) ** 2 for v in x)
                if denominator > 1e-10:
                    duration = -sum((v - mu) * w for v, w in zip(x, y)) / denominator
        series.append(
            {
                "d": d,
                "nav": live.nav,
                "duration": duration,
                "benchmark": bench.nav,
                "dd": live.dd,
                "cash": live.cash,
                "pending": sum(v for _, v in live.due),
                "positions": live.positions.copy(),
                "income": live.income,
                "cost": live.fees + live.impact,
            }
        )

    def stats(key, cut=0):
        return perf(
            [r[key] for r in series[cut:]],
            series[cut - 1][key] if cut else cfg.capital,
            days[max(0, cut - 1) :],
        )

    test = None
    if cfg.testFrom:
        cut = next(i for i, d in enumerate(days) if d >= str(cfg.testFrom))
        test = {"strategy": stats("nav", cut), "benchmark": stats("benchmark", cut)}
    if blocked == len(signals):
        raise ValueError("没有形成有效信号，请检查曲线覆盖或缩短预热期")
    return {
        "strategy": stats("nav"),
        "benchmark": stats("benchmark"),
        "test": test,
        "series": series,
        "orders": live.orders,
        "benchmarkOrders": bench.orders,
        "signals": signals,
        "blocked": blocked,
        "estimates": estimates,
        "limited": live.limited,
        "monthly": {d: r - 1 for d, r in monthly.items()},
        "turnover": live.traded / mean(r["nav"] for r in series),
        "fees": live.fees,
        "impact": live.impact,
        "income": live.income,
        "price": live.nav - cfg.capital - live.income + live.fees + live.impact,
    }
