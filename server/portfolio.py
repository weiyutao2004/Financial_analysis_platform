"""Shared, ticket-based FX margin ledger for live quotes and daily exercises."""

from collections import deque
from datetime import datetime

from .spot import money


def rate(quotes, source, target, liability=False):
    """Fewest fresh legs. Sell positive proceeds, buy back negative proceeds."""
    if source == target:
        return 1.0
    edges = {}
    for symbol, q in sorted(quotes.items()):
        if not q["active"]:
            continue
        a, b = symbol.split("_")
        edges.setdefault(a, []).append((b, q["ask" if liability else "bid"]))
        edges.setdefault(b, []).append((a, 1 / q["bid" if liability else "ask"]))
    seen = {source}
    queue = deque([(source, 1.0)])
    while queue:
        cur, mult = queue.popleft()
        for dest, f in edges.get(cur, []):
            if dest == target:
                return mult * f
            if dest not in seen:
                seen.add(dest)
                queue.append((dest, mult * f))
    raise ValueError("缺少可用的结算汇率")


def convertible(symbol, currency, quotes):
    if symbol not in quotes:
        return False
    try:
        rate(quotes, symbol[4:], currency)
    except ValueError:
        return False
    return True


def init(cfg):
    return {
        "config": cfg,
        "balance": money(cfg["initial"]),
        "positions": [],
        "serial": 0,
        "trades": 0,
        "wins": 0,
        "day": None,
        "peak": cfg["initial"],
        "drawdown": 0,
        "version": 1,
    }


def totals(a):
    ps = a["positions"]
    margin = money(sum(p["margin"] for p in ps))
    pnl = money(sum(p["floatPnl"] for p in ps))
    equity = money(a["balance"] + pnl)
    return {
        "equity": equity,
        "margin": margin,
        "free": money(equity - margin),
        "floatPnl": pnl,
        "ratio": 100 * equity / margin if margin else None,
        "financing": money(sum(p["financing"] for p in ps)),
        "gap": any(p["gap"] for p in ps),
        "exitPrice": ps[0]["exitPrice"] if ps else None,
    }


def mark(p, cfg, quotes, day):
    q = quotes[p["symbol"]]
    price = q["bid" if p["side"] > 0 else "ask"]
    delta = p["units"] * p["side"] * (price - p["price"])
    factor = rate(quotes, p["symbol"][4:], cfg["currency"], delta < 0)
    elapsed = max(
        0,
        (
            datetime.fromisoformat(day) - datetime.fromisoformat(p["day"])
        ).total_seconds(),
    )
    financing = money(p["notional"] * cfg["financing"] / 100 * elapsed / (365 * 86400))
    fee = money(p["entryFee"] + cfg["fee"])
    p.update(
        exitPrice=price,
        exitBid=q["bid"],
        exitAsk=q["ask"],
        conversion=factor,
        native=delta,
        financing=financing,
        fees=fee,
        floatPnl=money(delta * factor - financing - fee),
    )


def enter(a, cmd, quotes, day):
    symbol = cmd["symbol"]
    q = quotes[symbol]
    side = 1 if cmd["action"] == "long" else -1
    px = q["ask" if side > 0 else "bid"]
    cfg = a["config"]
    fixed = cfg.get("kind") == "intraday"
    if fixed:
        # Only the stored book can supply account terms. Historical exercises
        # have a separate sizing and liquidation contract.
        if not cmd.get("lots") or "terms" in cmd:
            raise ValueError("固定杠杆账户必须按手数下单")
        terms = {"leverage": cfg["leverage"], "stop": cmd["stop"], "take": cmd["take"]}
    else:
        terms = cmd["terms"]
        if terms["leverage"] > cfg["maxLeverage"]:
            raise ValueError("超过账户杠杆上限")
    lev = terms["leverage"]
    # Size the base amount from a fixed entry notional in the account currency.
    unit = (
        1.0
        if symbol[:3] == cfg["currency"]
        else px * rate(quotes, symbol[4:], cfg["currency"], True)
    )
    if fixed:
        units = round(cmd["lots"] * 100) * cfg["lotSize"] / 100
        nominal = money(units * unit)
        margin = money(nominal / lev)
    else:
        margin = money(a["balance"] * terms["allocation"] / 100)
        nominal = margin * lev
        units = nominal / unit
    if margin <= 0 or margin > totals(a)["free"]:
        raise ValueError("保证金超出可用资金")
    if terms["stop"] and (q["ask"] - q["bid"]) / px * 100 >= terms["stop"]:
        raise ValueError("点差已经达到止损距离，已取消开仓")
    p = {
        **terms,
        "allocation": 100 * margin / a["balance"],
        "ticket": a["serial"] + 1,
        "symbol": symbol,
        "day": day,
        "action": cmd["action"],
        "side": side,
        "units": units,
        "entryBid": q["bid"],
        "entryAsk": q["ask"],
        "price": px,
        "margin": margin,
        "notional": nominal,
        "entryFee": cfg["fee"],
        "gap": False,
    }
    if fixed:
        p["lots"] = cmd["lots"]
    mark(p, cfg, quotes, day)
    a["positions"].append(p)
    state = totals(a)
    if fixed and state["free"] < 0:
        a["positions"].pop()
        raise ValueError("计入点差和费用后可用保证金不足")
    if not fixed and state["ratio"] <= cfg["liquidation"]:
        a["positions"].pop()
        raise ValueError("交易成本过高，开仓将触及强平线")
    a["serial"] = p["ticket"]
    a["version"] += 1
    return p


def leave(a, p, quotes, day, reason, percent=100, *, lots=None):
    leg = p.copy()
    if lots is not None:
        # Split in integer hundredths so repeated fills cannot leave dust.
        count = round(lots * 100)
        total = round(p["lots"] * 100)
        if not 0 < count <= total:
            raise ValueError("平仓手数必须大于零且不超过持仓手数")
        fraction = count / total
    else:
        fraction = percent / 100
    if fraction == 1:
        a["positions"].remove(p)
    else:
        for field in ("notional", "margin", "entryFee"):
            leg[field] = money(p[field] * fraction)
        if not 0 < leg["margin"] < p["margin"]:
            raise ValueError("部分平仓金额过小")
        for field in ("notional", "margin", "entryFee"):
            p[field] = money(p[field] - leg[field])
        if lots is None:
            leg["units"] = p["units"] * fraction
            p["units"] -= leg["units"]
        else:
            size = a["config"]["lotSize"]
            leg.update(lots=count / 100, units=count * size / 100)
            p.update(lots=(total - count) / 100, units=(total - count) * size / 100)
        mark(p, a["config"], quotes, day)
        mark(leg, a["config"], quotes, day)
    a["balance"] = money(a["balance"] + leg["floatPnl"])
    a["trades"] += 1
    a["wins"] += int(leg["floatPnl"] > 0)
    a["version"] += 1
    return {
        **leg,
        "end": day,
        "exit": leg["exitPrice"],
        "pnl": leg["floatPnl"],
        "reason": reason,
        "balance": a["balance"],
        "snapshot": a.get("snapshot"),
    }


def risk(a, quotes, day, symbol, gap=False):
    """Settle margin calls before per-ticket stops. Never synthesize a missing price."""
    rows = []
    for p in a["positions"]:
        p["stale"] = not convertible(p["symbol"], a["config"]["currency"], quotes)
        if p["symbol"] == symbol:
            p["gap"] |= gap
        if not p["stale"]:
            mark(p, a["config"], quotes, day)
    if not any(p["stale"] for p in a["positions"]):
        if a["config"].get("kind") == "intraday":
            # One complete, fresh valuation. The ledger commits every fill
            # and the closed book together, including any negative balance.
            if totals(a)["equity"] <= 0:
                for p in list(a["positions"]):
                    rows.append(leave(a, p, quotes, day, "强制平仓"))
                return rows
        else:
            while a["positions"] and totals(a)["ratio"] <= a["config"]["liquidation"]:
                worst = min(a["positions"], key=lambda p: p["floatPnl"])
                rows.append(leave(a, worst, quotes, day, "强制平仓"))
    for p in list(a["positions"]):
        if p["symbol"] != symbol or p["stale"]:
            continue
        move = round(p["side"] * (p["exitPrice"] / p["price"] - 1) * 100, 10)
        if p["stop"] and move <= -p["stop"]:
            rows.append(leave(a, p, quotes, day, "止损"))
        elif p["take"] and move >= p["take"]:
            rows.append(leave(a, p, quotes, day, "止盈"))
    return rows


def record(a):
    equity = totals(a)["equity"]
    a["peak"] = max(a["peak"], equity)
    a["drawdown"] = max(a["drawdown"], 100 * (1 - equity / a["peak"]))
    return equity
