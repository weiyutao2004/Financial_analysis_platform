"""Fixed-month USD/CNH short hedge. All monetary outputs except USD NAV are CNH."""

import csv
import io
import itertools
import re
from bisect import bisect_right
from datetime import date, timedelta

from pydantic import Field

from .analytics import Input
from .onshore import CURRENCIES
from .research import day, fund, number

QUOTE_HEADER = [
    "date",
    "contract",
    "last_trade",
    "spot_bid",
    "spot_ask",
    "future_bid",
    "future_ask",
    "settle",
    "bid_size",
    "ask_size",
]
INCOME_HEADER = ["date", "fund", "currency", "per10k", "published"]
LOT = 100_000


class Files(Input):
    income: str = Field(default="", max_length=250_000)
    quotes: str = Field(default="", max_length=250_000)


class Settings(Files):
    contract: str = Field(max_length=40)
    fund: str = Field(max_length=40)
    start: date
    end: date
    usd: float = Field(gt=0, le=1e10)
    funding: float = Field(ge=-5, le=50)
    delay: int = Field(ge=0, le=3650, strict=True)
    trigger: float = Field(ge=-5000, le=5000)
    slip: float = Field(ge=0, le=500)
    fee: float = Field(ge=0, le=10000)
    margin: float = Field(ge=0, le=1e6)
    reserve: float = Field(ge=0, le=1e12)


def records(text, header):
    reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")), strict=True)
    if reader.fieldnames != header:
        raise ValueError("CSV 表头与模板不一致")
    rows = list(reader)
    if not 2 <= len(rows) <= 4000 or any(
        None in r or not all(r.values()) for r in rows
    ):
        raise ValueError("请提供 2–4000 行完整数据")
    return rows


def imports(files, today):
    result = {"funds": {}, "contracts": {}}
    if files.income:
        nav = (
            files.income.lstrip("\ufeff").splitlines()[:1]
            == ["date,fund,currency,total_return"]
        )
        rows = records(
            files.income,
            ["date", "fund", "currency", "total_return"] if nav else INCOME_HEADER,
        )
        name = rows[0]["fund"]
        currency = rows[0]["currency"]
        if not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9.-]{0,24}", name
        ) or currency not in CURRENCIES | {"CNH"}:
            raise ValueError("基金代码或币种不识别")
        if any(r["fund"] != name or r["currency"] != currency for r in rows):
            raise ValueError("每份文件限一只基金及单一币种")
        result["funds"]["FILE-" + name] = fund(
            name,
            currency,
            "nav" if nav else "income",
            [
                {"day": r["date"], "index": number(r["total_return"], 0.0001, 1e8)}
                for r in rows
            ]
            if nav
            else [
                {
                    "day": r["date"],
                    "income": number(r["per10k"], -50, 100),
                    "published": r["published"],
                }
                for r in rows
            ],
            today,
        )
    if files.quotes:
        rows = records(files.quotes, QUOTE_HEADER)
        code = rows[0]["contract"]
        expiry = date.fromisoformat(rows[0]["last_trade"])
        if (
            not re.fullmatch(r"(SGX|CUS|CNH)-[0-9]{6}", code)
            or expiry.strftime("%Y%m") != code[-6:]
        ):
            raise ValueError("应为 SGX、CUS 或 CNH 的具体年月，最后交易日须在合约月内")
        quotes = {}
        for r in rows:
            d = r["date"]
            if (
                day(d, today) >= expiry
                or d in quotes
                or r["contract"] != code
                or r["last_trade"] != expiry.isoformat()
            ):
                raise ValueError("报价重复、合约不一致或已到最后交易日")
            s, b, f, a, m = [number(r[k], 4, 12) for k in QUOTE_HEADER[3:8]]
            sizes = [int(r[k]) for k in QUOTE_HEADER[-2:]]
            if (
                min(sizes) < 0
                or max(sizes) > 10**7
                or s > b
                or f > a
                or max(a, b, m) / min(s, f, m) > 1.1
            ):
                raise ValueError("买卖方向、价差或挂单量异常")
            quotes[d] = {
                "day": d,
                "spotBid": s,
                "spotAsk": b,
                "spot": (s + b) / 2,
                "bid": f,
                "ask": a,
                "mark": m,
                "bidSize": sizes[0],
                "askSize": sizes[1],
                "expiry": expiry.isoformat(),
            }
        result["contracts"]["FILE-" + code] = [quotes[d] for d in sorted(quotes)]
    return result


def fund_path(product, dates):
    """Return per-observation wealth factors and the most recent information used."""
    if product["currency"] != "USD":
        raise ValueError("美元投资端只允许 USD 份额")
    kind = product["kind"]
    rows = {date.fromisoformat(x["day"]): x for x in product["rows"]}
    days = sorted(rows)
    factor = 1.0
    start = dates[0]
    last = start
    result = []
    if kind == "income":
        if days[0] > start + timedelta(days=1) or days[-1] < dates[-1]:
            raise ValueError("万份收益未覆盖完整持有期")
        events = sorted(
            (date.fromisoformat(r["published"]), r["income"])
            for d, r in rows.items()
            if start < d <= dates[-1]
        )
        cursor = 0
    for d in dates:
        rate = None
        asof = None
        pending = 0
        if kind == "rate":
            # Accrue each calendar day using only older information, including over weekends.
            while last < d:
                i = bisect_right(days, last - timedelta(days=2)) - 1
                if i < 0 or (last - days[i]).days > 8:
                    raise ValueError("七日年化序列缺失或超过 8 天未更新")
                asof = days[i].isoformat()
                rate = rows[days[i]]["rate"]
                factor *= 1 + rate / 36500
                last += timedelta(days=1)
        elif kind == "income":
            while cursor < len(events) and events[cursor][0] <= d:
                asof = events[cursor][0].isoformat()
                factor *= 1 + events[cursor][1] / 10000
                cursor += 1
            pending = (d - start).days - cursor
        elif kind in ("etf", "nav"):
            i = bisect_right(days, d) - 1
            if (
                i < 0
                or (d - days[i]).days > 5
                or (d in (start, dates[-1]) and d != days[i])
            ):
                raise ValueError("基金买卖日无复权值或中间缺口过长")
            factor = rows[days[i]]["index"] / rows[start]["index"]
            asof = days[i].isoformat()
        else:
            raise ValueError("基金类型不支持")
        result.append(
            {"factor": factor, "known": asof, "rate": rate, "pending": pending}
        )
    return result


def simulate(cfg, research, today):
    extra = imports(cfg, today)
    product = (research["funds"] | extra["funds"]).get(cfg.fund)
    series = (research["contracts"] | extra["contracts"]).get(cfg.contract)
    if not series or not product:
        raise ValueError("请选择可用的合约与基金")
    quotes = [
        q for q in series if cfg.start.isoformat() <= q["day"] <= cfg.end.isoformat()
    ]
    dates = [date.fromisoformat(q["day"]) for q in quotes]
    if len(dates) < 2 or dates[0] != cfg.start or dates[-1] != cfg.end:
        raise ValueError("请选同一合约内有报价的起止日，结束日需晚于开始日")
    gap = max((b - a).days for a, b in itertools.pairwise(dates))
    if gap > 7:
        raise ValueError("期现数据缺口超过 7 天，请缩短区间")
    path = fund_path(product, dates)
    slip = cfg.slip / 10000
    principal = cfg.usd * (quotes[0].get("spotAsk", quotes[0]["spot"]) + slip)
    ledger = []
    for q, d, v in zip(quotes, dates, path, strict=True):
        elapsed = (d - cfg.start).days
        exit_spot = q.get("spotBid", q["spot"]) - slip
        usd = v["factor"] * cfg.usd
        interest = principal * cfg.funding / 100 * elapsed / 365
        ledger.append(
            dict(
                **v,
                day=q["day"],
                usd=usd,
                spot=q["spot"],
                exitSpot=exit_spot,
                mark=q["mark"],
                basis=round((q["mark"] - q["spot"]) * 10000, 6),
                interest=interest,
                cash=usd * exit_spot - principal - interest,
            )
        )

    def run(rule, target):
        held = 0
        entered = False
        previous = None
        cumulative = fees = peak = drawdown = capital = 0.0
        records = []
        entry = None
        for i, (q, d, row) in enumerate(zip(quotes, dates, ledger, strict=True)):
            final = i == len(quotes) - 1
            bid = q.get("bid", q["mark"]) - slip
            ask = q.get("ask", q["mark"]) + slip
            open_requirement = 0.0
            action = ""
            fill = None
            # Only the previous close can trigger today's order.
            signal = (
                rule in ("full", "half")
                or (rule == "delay" and (d - cfg.start).days >= cfg.delay)
                or (
                    rule == "trigger"
                    and i > 0
                    and ledger[i - 1]["basis"] >= cfg.trigger
                )
            )
            if target and not entered and signal and not final:
                if q.get("bidSize", target) < target:
                    action = "买盘不足"
                else:
                    action = "卖出开仓"
                    entry = q["day"]
                    entered = True
                    held = target
                    previous = fill = bid
                    fees += held * cfg.fee
                    open_requirement = held * cfg.margin + fees
            change = 0.0
            if held:
                if final:
                    if q.get("askSize", held) < held:
                        return {
                            "rule": rule,
                            "error": "平仓卖盘不足，无法完成交易",
                            "records": records,
                        }
                    fill = ask
                    action = "买入平仓"
                    fees += held * cfg.fee
                mark = ask if final else q["mark"]
                change = held * LOT * (previous - mark)
                previous = mark
                cumulative += change
                if final:
                    held = 0
            need = max(open_requirement, held * cfg.margin - cumulative + fees)
            capital = max(capital, need)
            pnl = row["cash"] + cumulative - fees
            peak = max(peak, pnl)
            drawdown = max(drawdown, peak - pnl)
            records.append(
                {
                    "action": action,
                    "fill": fill,
                    "held": held,
                    "change": change,
                    "futures": cumulative,
                    "fees": fees,
                    "pnl": pnl,
                    "need": need,
                }
            )
        return {
            "rule": rule,
            "entry": entry,
            "lots": target if entered else 0,
            "records": records,
            "pnl": pnl,
            "futures": cumulative,
            "fees": fees,
            "drawdown": drawdown,
            "capital": capital,
            "topup": max(0, capital - cfg.reserve),
            "pct": pnl / principal * 100,
        }

    lots = int(cfg.usd / LOT)
    strategies = [
        run(rule, target)
        for rule, target in (
            ("none", 0),
            ("half", int(cfg.usd * 0.5 / LOT)),
            ("full", lots),
            ("delay", lots),
            ("trigger", lots),
        )
    ]
    return {
        "principal": principal,
        "gap": gap,
        "ledger": ledger,
        "strategies": strategies,
        "fundKind": product["kind"],
        "quoteKind": "book" if "bid" in quotes[0] else "reference",
        "fund": cfg.fund,
        "contract": cfg.contract,
    }
