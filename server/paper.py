"""FX paper ledger. No broker connectivity. All amounts use the quote currency."""

import itertools
from bisect import bisect_left
from datetime import date, datetime
from math import isfinite
from typing import Literal

from pydantic import Field, model_validator

from .analytics import Input
from .onshore import CURRENCIES, exchange_rates
from .spot import money

Action = Literal["long", "short", "flat"]
LOOKBACK = 21


class Pair(Input):
    origin: str = Field(default="USD", max_length=3)
    target: str = Field(default="EUR", max_length=3)

    @model_validator(mode="after")
    def validate_pair(self):
        if self.origin == self.target or not {self.origin, self.target} <= CURRENCIES:
            raise ValueError("请选择不同的受支持币种")
        return self


class Terms(Input):
    leverage: int = Field(default=5, ge=1, le=100, strict=True)
    allocation: float = Field(default=10, gt=0, le=100)
    stop: float = Field(default=0, ge=0, le=99)
    take: float = Field(default=0, ge=0, le=99)


class Setup(Pair):
    kind: Literal["paper", "manual", "model", "rule"]
    snapshot: int = Field(gt=0)
    initial: float = Field(default=100000, ge=100, le=1e9)
    spread: float = Field(default=2, ge=0, le=200)
    fee: float = Field(default=0, ge=0, le=100000)
    financing: float = Field(default=0, ge=0, le=100)
    start: date | None = None
    hold: int = Field(default=5, strict=True, ge=1, le=90)
    rounds: int = Field(default=10, strict=True, ge=1, le=100)
    terms: Terms = Field(default_factory=Terms)


class Order(Input):
    version: int = Field(ge=1, strict=True)
    action: Literal["long", "short", "flat", "close", "next"]
    snapshot: int = Field(gt=0)
    terms: Terms | None = None
    percent: float = Field(100, gt=0, le=100)


def quotes(m, pair):
    data = exchange_rates(
        m.get("onshore", {}).get("series", {}), pair["origin"], pair["target"]
    )
    cutoff = m.get("market_asof", m["asof"])[:10]
    return {
        d: v
        for d, v in sorted(data.items())
        if d <= cutoff and v is not None and isfinite(v) and v > 0
    }


def initialize(cfg, m, model=None):
    params = cfg.model_dump(mode="json")
    prices = quotes(m, params)
    dates = list(prices)
    if not dates:
        raise ValueError("快照缺少同日汇率")
    if cfg.kind == "paper":
        i = len(dates) - 1
    else:
        i = bisect_left(dates, str(cfg.start)) if cfg.start else LOOKBACK
        if i < LOOKBACK or i + cfg.hold + 1 >= len(dates):
            raise ValueError("起点前需要 21 条报价，之后要有下一笔成交价和完整持有期")
        params["rounds"] = min(cfg.rounds, (len(dates) - 1 - i) // (1 + cfg.hold))
    d = dates[i]
    initial = money(cfg.initial)
    params["initial"] = initial
    a = {
        "config": params,
        "model": model,
        "day": d,
        "mid": prices[d],
        "balance": initial,
        "position": None,
        "history": [],
        "curve": [[d, initial]],
        "snapshot": m["id"],
        "startDay": d,
        "trail": [[k, prices[k]] for k in dates[max(0, i - 60) : i + 1]],
    }

    if cfg.kind != "paper" and not can_replay(a):
        raise ValueError("按当前保证金和成本无法双向开仓，请降低成本或调整仓位")
    return a


def side_price(account, mid, side):
    return mid * (1 + side * account["config"]["spread"] / 10000)


def mark(a):
    p = a["position"]
    balance = a["balance"]
    if not p:
        return {
            "equity": balance,
            "free": balance,
            "margin": 0,
            "ratio": None,
            "floatPnl": 0,
        }
    cfg = a["config"]
    exit_price = side_price(a, a["mid"], -p["side"])
    elapsed = datetime.fromisoformat(a["day"]) - datetime.fromisoformat(p["day"])
    days = elapsed.total_seconds() / 86400
    financing = money(p["notional"] * cfg["financing"] / 100 * days / 365)
    net = money(
        p["side"] * p["units"] * (exit_price - p["price"])
        - p["entryFee"]
        - cfg["fee"]
        - financing
    )
    equity = money(balance + net)
    return {
        "equity": equity,
        "free": money(equity - p["margin"]),
        "margin": p["margin"],
        "ratio": equity / p["margin"] * 100,
        "floatPnl": net,
        "financing": financing,
        "exitPrice": exit_price,
    }


def record(a):
    equity = mark(a)["equity"]
    a["curve"].append([a["day"], equity])


def enter(a, action, terms):
    if a["position"] or action not in ("long", "short") or a["balance"] <= 0:
        raise ValueError("请先平仓或新建有可用资金的账户")
    side = 1 if action == "long" else -1
    price = side_price(a, a["mid"], side)
    margin = money(a["balance"] * terms["allocation"] / 100)
    if margin <= 0 or margin > a["balance"]:
        raise ValueError("保证金超出可用资金")
    nominal = margin * terms["leverage"]
    a["position"] = dict(
        day=a["day"],
        action=action,
        side=side,
        price=price,
        margin=margin,
        notional=nominal,
        units=nominal / price,
        entryFee=a["config"]["fee"],
        **terms,
    )
    if mark(a)["ratio"] <= 50:
        a["position"] = None
        raise ValueError("交易成本过高，开仓将触及强平线")
    record(a)


def leave(a, reason, percent=100):
    if not a["position"]:
        raise ValueError("当前没有持仓")
    position = a["position"]
    p = position.copy()
    if percent < 100:
        for k in ("margin", "notional", "entryFee"):
            p[k] = money(position[k] * percent / 100)
        if not 0 < p["margin"] < position["margin"]:
            raise ValueError("部分平仓金额过小")
        for k in ("margin", "notional", "entryFee"):
            position[k] = money(position[k] - p[k])
        for k in ("units", "allocation"):
            p[k] *= percent / 100
            position[k] -= p[k]
    else:
        a["position"] = None
    state = mark(dict(a, position=p))
    a["balance"] = state["equity"]
    row = dict(
        **p,
        end=a["day"],
        exit=state["exitPrice"],
        pnl=state["floatPnl"],
        balance=a["balance"],
        financing=state["financing"],
        reason=reason,
        snapshot=a["snapshot"],
    )
    a["history"].append(row)
    record(a)
    return row


def tick(a, day, mid):
    if day <= a["day"]:
        return
    a["mid"], a["day"] = mid, day
    a["trail"] = (a["trail"] + [[day, mid]])[-61:]
    return check_risk(a)


def check_risk(a):
    if p := a["position"]:
        state = mark(a)
        change = round(p["side"] * (state["exitPrice"] / p["price"] - 1) * 100, 10)
        if state["ratio"] <= 50:
            return leave(a, "强制平仓")
        if p["stop"] and change <= -p["stop"]:
            return leave(a, "止损")
        if p["take"] and change >= p["take"]:
            return leave(a, "止盈")
    record(a)


def advance(a, m):
    """Mark a personal account once per new daily fixing, including skipped updates."""
    if a["config"]["kind"] != "paper" or m["id"] <= a["snapshot"]:
        return
    a["snapshot"] = m["id"]
    series = quotes(m, a["config"])
    a["unavailable"] = (
        not series
        or max(series) < a["day"]
        or (max(series) == a["day"] and series[a["day"]] != a["mid"])
    )
    for d, mid in series.items():
        if d > a["day"]:
            tick(a, d, mid)


def manual_order(a, cmd):
    if a.get("unavailable"):
        raise ValueError("报价缺失、倒退或同日修订，暂停交易，保留上次估值")
    if cmd.action == "close":
        leave(a, "手动平仓" if cmd.percent == 100 else "部分平仓", cmd.percent)
        if a["position"]:
            check_risk(a)
    elif cmd.action in ("long", "short") and cmd.terms:
        enter(a, cmd.action, cmd.terms.model_dump())
    else:
        raise ValueError("请选择方向和保证金参数")


def can_replay(a):
    # Check both directions at the signal, before any paid inference. Relative
    # spread makes the instantaneous round-trip cost independent of the mid.
    for direction in ("long", "short"):
        try:
            enter(dict(a, curve=[]), direction, a["config"]["terms"])
        except ValueError:
            return False
    return True


def finished(a):
    return a["balance"] <= 0 or (
        a["config"]["kind"] != "paper"
        and (len(a["history"]) >= a["config"]["rounds"] or not can_replay(a))
    )


def signals(prices, day):
    # Omit absolute dates, instrument identity and price levels from model input.
    past = [p for d, p in prices.items() if d <= day][-LOOKBACK - 1 :]
    if len(past) != LOOKBACK + 1:
        raise ValueError("历史观测不足")
    return [round((v / u - 1) * 100, 6) for u, v in itertools.pairwise(past)]


def step(a, m, cmd, decide):
    cfg = a["config"]
    kind = cfg["kind"]
    if finished(a) or m["id"] != cfg["snapshot"]:
        raise ValueError("本轮已结束或快照不一致")
    prices = quotes(m, cfg)
    day = a["day"]
    dates = list(prices)
    i = dates.index(day)
    end = i + 1 + cfg["hold"]
    if end >= len(dates):
        raise ValueError("剩余数据不足")
    values = signals(prices, day)
    if kind == "manual" and cmd.action in ("long", "short", "flat"):
        action, note = cmd.action, "个人选择"
    elif kind == "rule" and cmd.action == "next":
        diff = prices[day] - prices[dates[i - 5]]
        action = "long" if diff > 0 else "short" if diff < 0 else "flat"
        note = "前 5 个报价间隔的涨跌方向"
    elif kind == "model" and cmd.action == "next":
        action, note = decide(
            {
                "returnsPct": values,
                "hold": cfg["hold"],
                "spreadBp": cfg["spread"],
                "terms": cfg["terms"],
                "financingAnnual": cfg["financing"],
                "feePct": round(100 * cfg["fee"] / a["balance"], 6),
            }
        )
    else:
        raise ValueError("本场决策方式与操作不符")
    # Only after a decision, execute at the NEXT quote. Score direction at
    # the fixed horizon even if the position was liquidated earlier.
    start = dates[i + 1]
    tick(a, start, prices[start])
    row = None
    if action != "flat":
        enter(a, action, cfg["terms"])
    for d in dates[i + 2 : end + 1]:
        row = tick(a, d, prices[d]) or row
    if a["position"]:
        row = leave(a, "到期")
    if not row:
        row = {
            "day": start,
            "action": "flat",
            "end": a["day"],
            "pnl": 0,
            "balance": a["balance"],
            "reason": "观望",
        }
        a["history"].append(row)
    move = (prices[dates[end]] / prices[start] - 1) * 100
    row.update(
        signal=day,
        note=note,
        move=move,
        horizon=dates[end],
        inputReturns=values,
        correct=(move > 0 if action == "long" else move < 0)
        if action != "flat"
        else None,
    )


def performance(a):
    trades = [r for r in a["history"] if r["action"] != "flat"]
    scored = [r for r in trades if r.get("correct") is not None]
    peak = a["config"]["initial"]
    drawdown = 0
    for _, equity in a["curve"]:
        peak = max(peak, equity)
        drawdown = max(drawdown, 100 * (1 - equity / peak))
    return {
        "done": finished(a),
        "drawdown": drawdown,
        "trades": len(trades),
        "wins": sum(r["pnl"] > 0 for r in trades),
        "accuracy": 100 * sum(r["correct"] for r in scored) / len(scored)
        if scored
        else None,
    }


def view(a, ident, version):
    return dict(**a, id=ident, version=version, **mark(a), **performance(a))
