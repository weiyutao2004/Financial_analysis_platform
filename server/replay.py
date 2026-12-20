"""One deterministic minute engine for both players and all benchmarks."""

from datetime import UTC, datetime
from math import sqrt
from typing import Literal

from pydantic import Field

from . import paper, portfolio
from .spot import money

SPANS = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60, "H4": 240, "D1": 1440}


class Choice(paper.Terms):
    action: Literal["wait", "long", "short", "close", "all", "modify"] = "wait"
    ticket: int | None = Field(None, gt=0, strict=True)
    percent: float = Field(100, gt=0, le=100)
    reason: str = Field("", max_length=300)


def group(rows, span, side, scale=1):
    """Input is already clipped at the decision cutoff. Never fill a gap."""
    n = SPANS[span]
    target = []
    for i, row in enumerate(rows):
        t = row["t"] // (n * 60) * n * 60
        o, h, l, c = [v * scale for v in row[side]]
        if not target or target[-1]["t"] != t:
            target.append(
                {
                    "t": t,
                    "o": o,
                    "h": h,
                    "l": l,
                    "c": c,
                    "start": i,
                    "end": i,
                    "count": row["count"],
                }
            )
        else:
            b = target[-1]
            b.update(
                h=max(b["h"], h),
                l=min(b["l"], l),
                c=c,
                end=i,
                count=b["count"] + row["count"],
            )
    for b in target:
        b["complete"] = b["end"] - b["start"] + 1 == n
    return target


def indicators(bars):
    """Trailing SMA/Bollinger 20, EMA20, Wilder RSI/ATR14, MACD 12/26/9."""
    closes = []
    if not bars:
        return
    fast = slow = ema = prev = bars[0]["c"]
    gain = loss = atr = signal = 0
    for i, b in enumerate(bars):
        c = b["c"]
        delta = c - prev
        fast += (c - fast) * 2 / 13
        slow += (c - slow) * 2 / 27
        ema += (c - ema) * 2 / 21
        macd = fast - slow
        signal += (macd - signal) / 5
        tr = max(b["h"], prev) - min(b["l"], prev)
        atr += (tr - atr) / min(i + 1, 14)
        if i:
            gain += (max(delta, 0) - gain) / min(i, 14)
            loss += (max(-delta, 0) - loss) / min(i, 14)
        closes.append(c)
        b.update(ema=ema, macd=macd, signal=signal, hist=macd - signal)
        if i >= 13:
            b["atr"] = atr
        if i >= 14:
            b["rsi"] = 100 * gain / (gain + loss) if gain + loss else 50
        if i >= 19:
            tail = closes[-20:]
            ma = sum(tail) / 20
            band = 2 * sqrt(sum((v - ma) ** 2 for v in tail) / 20)
            b.update(ma=ma, upper=ma + band, lower=ma - band)
        prev = c


def visible(rows, warm, span, side, blind):
    scale = 100 / rows[0]["mid"][3] if blind else 1
    bars = group(rows, span, side, scale)
    indicators(bars)
    for b in bars:
        t = b.pop("t")
        b["start"] -= warm
        b["end"] -= warm
        b["label"] = str(b["start"]) if blind else stamp(t)[:16].replace("T", " ")
        for key, value in b.items():
            if isinstance(value, float):
                b[key] = round(value, 8)
    return bars


def stamp(t):
    return datetime.fromtimestamp(t, UTC).isoformat()


def init(cfg, symbol):
    book = portfolio.init(
        {
            "currency": symbol[4:],
            "initial": cfg["initial"],
            "fee": cfg["fee"],
            "financing": cfg["financing"],
            "maxLeverage": cfg["maxLeverage"],
            "liquidation": cfg["liquidation"],
        }
    )
    book.update(
        step=0,
        orders=[],
        history=[],
        ambiguous=0,
        notice="",
        spent=0,
        curve=[[money(cfg["initial"]), 0, 0, 0]],
    )
    return book


def quote(r, i, cfg):
    half = cfg["spread"]
    mid = r["mid"][i]
    if half is None:
        return r["bid"][i], r["ask"][i]
    return mid * (1 - half / 10000), mid * (1 + half / 10000)


def book_quote(symbol, bid, ask, cfg):
    slip = cfg["slip"] / 10000
    return {symbol: {"bid": bid * (1 - slip), "ask": ask * (1 + slip), "active": True}}


def mark(a, qs, when):
    for p in a["positions"]:
        portfolio.mark(p, a["config"], qs, when)


def close(a, p, qs, when, reason, step, percent=100):
    portfolio.mark(p, a["config"], qs, when)
    leg = portfolio.leave(a, p, qs, when, reason, percent)
    leg["exitStep"] = step
    # Half-spreads to the execution quote midpoint, including modeled slippage.
    leg["cost"] = money(
        leg["fees"]
        + leg["financing"]
        + leg["units"]
        * (leg["entryAsk"] - leg["entryBid"] + leg["exitAsk"] - leg["exitBid"])
        / 2
    )
    a["spent"] = money(a["spent"] + leg["cost"])
    a["history"].append(leg)


def margin_call(a, qs, when, step):
    mark(a, qs, when)
    while a["positions"] and portfolio.totals(a)["ratio"] <= a["config"]["liquidation"]:
        close(
            a,
            min(a["positions"], key=lambda p: p["floatPnl"]),
            qs,
            when,
            "强制平仓",
            step,
        )


def protect(a, symbol, cfg, r, step, opening=False):
    """Check gap opens first, then side-specific minute extrema. Stops win ties."""
    ob, oa = quote(r, 0, cfg)
    high = quote(r, 1, cfg) if not opening else (ob, oa)
    low = quote(r, 2, cfg) if not opening else (ob, oa)
    for p in list(a["positions"]):
        side = p["side"]
        stop = p["price"] * (1 - side * p["stop"] / 100)
        take = p["price"] * (1 + side * p["take"] / 100)
        hit_s = p["stop"] and (low[0] <= stop if side > 0 else high[1] >= stop)
        hit_t = p["take"] and (high[0] >= take if side > 0 else low[1] <= take)
        if not (hit_s or hit_t):
            continue
        if hit_s and hit_t:
            a["ambiguous"] += 1
        bid, ask = ob, oa
        if not opening:
            trigger = stop if hit_s else take
            # No synchronized opposite quote exists at the extremum.
            bid = trigger if side > 0 else trigger - (oa - ob)
            ask = trigger if side < 0 else trigger + (oa - ob)
        close(
            a,
            p,
            book_quote(symbol, bid, ask, cfg),
            stamp(r["t"] + (0 if opening else 60)),
            "止损" if hit_s else "止盈",
            step,
        )


def execute(a, symbol, cmd, qs, when, step):
    if cmd.action == "wait":
        return
    if cmd.action in ("long", "short"):
        if a["balance"] <= 0 or len(a["positions"]) >= 32:
            raise ValueError("余额不足或持仓已达上限")
        p = portfolio.enter(
            a,
            {
                "symbol": symbol,
                "action": cmd.action,
                "terms": cmd.model_dump(include=set(paper.Terms.model_fields)),
            },
            qs,
            when,
        )
        p["entryStep"] = step
        return
    if cmd.action == "all":
        for p in list(a["positions"]):
            close(a, p, qs, when, "手动平仓", step)
        return
    p = next((x for x in a["positions"] if x["ticket"] == cmd.ticket), None)
    if p is None:
        raise ValueError("请选择持仓")
    if cmd.action == "modify":
        p.update(stop=cmd.stop, take=cmd.take)
    else:
        close(a, p, qs, when, "手动平仓", step, cmd.percent)


def record(a, replace=False):
    value = portfolio.record(a)
    p = a["positions"]
    cost = a["spent"] + sum(
        x["fees"]
        + x["financing"]
        + x["units"] * (x["entryAsk"] - x["entryBid"] + x["exitAsk"] - x["exitBid"]) / 2
        for x in p
    )
    lev = sum(x["notional"] for x in p) / value if value > 0 else 0
    if replace:
        a["curve"].pop()
    a["curve"].append(
        [value, round((1 - value / a["peak"]) * 100, 6), round(lev, 5), money(cost)]
    )


def finish(a, symbol, cfg, r):
    qs = book_quote(symbol, *quote(r, 3, cfg), cfg)
    when = stamp(r["t"] + 60)
    for p in list(a["positions"]):
        close(a, p, qs, when, "结束结算", a["step"])
    record(a, True)


def step(a, symbol, cfg, rows, cmd, limit=None):
    # Only the first minute after the locked decision can receive its order.
    warm = cfg["warm"]
    start = a["step"]
    end = min(cfg["length"], start + (limit or cfg["interval"]))
    a["notice"] = ""
    for k in range(start + 1, end + 1):
        r = rows[warm + k - 1]
        a["step"] = k
        when = stamp(r["t"])
        qs = book_quote(symbol, *quote(r, 0, cfg), cfg)
        previous = a["trades"]
        margin_call(a, qs, when, k)
        protect(a, symbol, cfg, r, k, True)
        if k == start + 1:
            try:
                if a["trades"] != previous and cmd.action != "wait":
                    raise ValueError("跳空触发风控，本期指令已取消")
                execute(a, symbol, cmd, qs, when, k)
                if cmd.action == "modify":
                    protect(a, symbol, cfg, r, k, True)
            except ValueError as e:
                a["notice"] = str(e)
            a["orders"].append(dict(at=start, **cmd.model_dump(), notice=a["notice"]))
        protect(a, symbol, cfg, r, k)
        qs = book_quote(symbol, *quote(r, 3, cfg), cfg)
        margin_call(a, qs, stamp(r["t"] + 60), k)
        record(a)
    if end == cfg["length"]:
        finish(a, symbol, cfg, rows[warm + end - 1])


def metrics(a):
    net = [p["pnl"] for p in a["history"]]
    win = [x for x in net if x > 0]
    loss = [-x for x in net if x < 0]
    eq = a["curve"][-1][0]
    return {
        "equity": eq,
        "ret": 100 * (eq / a["config"]["initial"] - 1),
        "drawdown": a["drawdown"],
        "trades": len(net),
        "winRate": 100 * len(win) / len(net) if net else None,
        "payoff": sum(win) / len(win) / (sum(loss) / len(loss))
        if win and loss
        else None,
        "profitFactor": sum(win) / sum(loss) if loss else None,
        "leverage": max(x[2] for x in a["curve"]),
        "cost": a["curve"][-1][3],
        "calls": sum(p["reason"] == "强制平仓" for p in a["history"]),
        "ambiguous": a["ambiguous"],
    }


def rule(rows, a, cfg):
    values = [r["mid"][3] for r in rows[-20:]]
    long = len(values) >= 20 and values[-1] > sum(values) / len(values)
    if long and not a["positions"]:
        return Choice(action="long", leverage=1, allocation=100, reason="MA20 ↑")
    if not long and a["positions"]:
        return Choice(action="all", reason="MA20 ↓")
    return Choice(reason="MA20")


def benchmarks(symbol, cfg, rows):
    out = {"cash": money(cfg["initial"])}
    for action in ("long", "short", "ma"):
        a = init(cfg, symbol)
        while a["step"] < cfg["length"]:
            if action == "ma":
                i = cfg["warm"] + a["step"]
                cmd = rule(rows[i - 20 : i], a, cfg)
            else:
                cmd = (
                    Choice(action=action, leverage=1, allocation=100)
                    if not a["step"]
                    else Choice()
                )
            step(a, symbol, cfg, rows, cmd)
        out[action] = a["balance"]
    return out
