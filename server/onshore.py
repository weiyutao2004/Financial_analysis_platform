"""H.10 reference rates, onshore quotes and extended CNY fund history, isolated from USD/CNH."""

import csv
import io
import json
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta

from bs4 import BeautifulSoup

from .research import MIRROR, day, fetch_source, number

# Each series is foreign currency units per USD. The CNY series is published under the H.10 source ID.
COUNTRIES = {
    "CNY": ("China", 4, 12),
    "EUR": ("Euro", 0.4, 2),
    "GBP": ("United Kingdom", 0.3, 2),
    "JPY": ("Japan", 50, 300),
    "CHF": ("Switzerland", 0.3, 2),
    "CAD": ("Canada", 0.5, 3),
    "AUD": ("Australia", 0.5, 4),
    "NZD": ("New Zealand", 0.5, 4),
    "NOK": ("Norway", 3, 30),
    "SEK": ("Sweden", 3, 30),
    "HKD": ("Hong Kong", 6, 10),
    "SGD": ("Singapore", 0.5, 3),
}
CURRENCIES = {"USD", *COUNTRIES}
KEYS = {"h10" if c == "CNY" else c: c for c in COUNTRIES}
H10 = "https://raw.githubusercontent.com/datasets/exchange-rates/HEAD/data/daily.csv"
SOURCES = {
    **{k: (f"USD/{c} · 美联储 H.10 副本", H10) for k, c in KEYS.items()},
    "boc": ("中国银行 · 美元现汇牌价", "https://www.boc.cn/sourcedb/whpj/"),
    **{
        k: (v + " · 长历史", f"https://fund.eastmoney.com/pingzhongdata/{k}.js")
        for k, v in MIRROR.items()
    },
}


def split_h10(raw):
    grouped = {c[0]: [] for c in COUNTRIES.values()}
    for row in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        if (
            row["Country"] in grouped
            and row["Date"] >= "2020-01-01"
            and row["Exchange rate"]
        ):
            grouped[row["Country"]].append((row["Date"], row["Exchange rate"]))
    return grouped


def validated_rates(grouped, currency, today):
    country, low, high = COUNTRIES[currency]
    prices = {}
    for d, value in grouped[country]:
        if day(d, today).weekday() >= 5 or d in prices:
            raise ValueError("日期重复或非工作日")
        prices[d] = number(value, low, high)
    if len(prices) < 1200:
        raise ValueError("长期参考汇率不足 1200 条")
    return prices


def h10(raw, today):
    return validated_rates(split_h10(raw), "CNY", today)


def exchange_rates(series, origin, target):
    def leg(currency):
        return series.get("h10" if currency == "CNY" else currency, {})

    a, b = leg(origin), leg(target)
    if origin == "USD":
        return {d: 1 / v for d, v in b.items()}
    if target == "USD":
        return a
    return {d: v / b[d] for d, v in a.items() if d in b}


def boc(raw, today):
    for tr in BeautifulSoup(raw.decode("utf-8"), "html.parser").select("tr"):
        cols = [td.get_text(strip=True) for td in tr.select("td")]
        if len(cols) < 7 or cols[0] != "美元":
            continue
        # The Bank of China quotes 100 USD. Ignore the adjacent cash columns.
        bid, ask = (number(cols[i], 400, 1200) / 100 for i in (1, 3))
        if bid > ask or ask / bid > 1.1:
            raise ValueError("现汇买卖价异常")
        d = cols[6][:10].replace(".", "-").replace("/", "-")
        day(d, today)
        return {d: [bid, ask]}
    raise ValueError("未找到美元现汇行")


def history(raw, code, today):
    # Treat the JavaScript response as untrusted text. Only read a JSON array.
    text = raw.decode("utf-8-sig")
    name = re.search(r'\bfS_code\s*=\s*["\'](\d+)["\']', text)
    match = re.search(r"\bData_millionCopiesIncome\s*=\s*", text)
    if not match or not name or name[1] != code:
        raise ValueError("基金代码或万份收益字段不匹配")
    rows, _ = json.JSONDecoder().raw_decode(text, match.end())
    values = {}
    for row in rows:
        stamp, income = (row["x"], row["y"]) if isinstance(row, dict) else row
        dt = (
            datetime.fromtimestamp(number(stamp, 0, 5e12) / 1000, UTC)
            + timedelta(hours=8)
        ).date()
        if dt < date(2020, 1, 1) or income is None:
            continue
        if dt > today or dt.isoformat() in values:
            raise ValueError("基金日期重复或晚于采集日")
        values[dt.isoformat()] = number(income, -50, 100)
    if len(values) < 180:
        raise ValueError("万份收益历史不足 180 天")
    return values


def domestic_history(code, funds, series):
    """Resolve one CNY fund for both the fund page and spot calculations.

    The long feed only supplies daily income. Keep the selected short feed's
    reported rates and trading status, preferring it on overlapping dates.
    Never alter the raw snapshot used for per-source exports.
    """
    product = funds.get(code)
    if code not in MIRROR or not series.get(code):
        return product
    recent = product["rows"] if product else []
    merged = {
        d: {"day": d, "income": income}
        for d, income in series[code].items()
        if income is not None
    }
    long_count = len(merged)
    for row in recent:
        d = row["day"]
        merged[d] = {
            **merged.get(d, {}),
            **{k: v for k, v in row.items() if v is not None},
        }
    rows = [merged[d] for d in sorted(merged)]
    if not rows:
        return product
    return {
        **(product or {}),
        "name": MIRROR[code],
        "currency": "CNY",
        "kind": "domestic",
        "rows": rows,
        "coverage": {
            "long": long_count,
            "recent": len(recent),
            "overlap": long_count + len(recent) - len(rows),
            "income": sum(r.get("income") is not None for r in rows),
            "rates": sum(r.get("rate") is not None for r in rows),
        },
    }


def extended_funds(snapshot):
    series = snapshot.get("onshore", {}).get("series", {})
    funds = snapshot.get("research", {}).get("funds", {})
    return {
        code: product
        for code in MIRROR
        if series.get(code) and (product := domestic_history(code, funds, series))
    }


def refresh(previous, funds, today):
    old = previous or {}
    data = {"reports": {}, "series": {}}

    def retrieve(k):
        return fetch_source(k, SOURCES, 15_000_000)

    with ThreadPoolExecutor(4) as pool:
        keys = [k for k in SOURCES if k not in KEYS or k == "h10"]
        batches = dict(zip(keys, pool.map(retrieve, keys), strict=True))
        grouped = None
        for k in SOURCES:
            raw, digest, error = batches["h10" if k in KEYS else k]
            prior = old.get("series", {}).get(k, {})
            try:
                if error:
                    raise ValueError(error)
                if k in KEYS:
                    if grouped is None:
                        grouped = split_h10(raw)
                    rows = validated_rates(grouped, KEYS[k], today)
                elif k == "boc":
                    rows = boc(raw, today)
                else:
                    rows = history(raw, k, today)
                    same = [
                        abs(r["income"] - rows[r["day"]])
                        for r in funds.get(k, {}).get("rows", [])
                        if r["day"] in rows
                    ]
                    if same and max(same) > 0.00011:
                        raise ValueError("万份收益与短期序列冲突")
                if prior and (
                    max(rows) < max(prior)
                    or (k != "boc" and len(rows) < len(prior) * 0.95)
                ):
                    raise ValueError("观测日期倒退或历史缩短")
                if k == "boc":
                    rows = prior | rows
            except (
                ValueError,
                TypeError,
                AttributeError,
                IndexError,
                KeyError,
                OverflowError,
                OSError,
                csv.Error,
            ) as exc:
                rows = prior
                error = error or "解析异常 · " + str(exc)[:65]
                digest = old.get("reports", {}).get(k, {}).get("sha256")
            last = max(rows, default=None)
            if error:
                state = "缓存" if rows else "不可用"
            elif (today - date.fromisoformat(last)).days > (12 if k in KEYS else 5):
                state = "已过期"
            else:
                state = "格式通过"
            data["series"][k] = rows
            data["reports"][k] = {
                "name": SOURCES[k][0],
                "url": SOURCES[k][1],
                "state": state,
                "error": error,
                "first": min(rows, default=None),
                "last": last,
                "count": len(rows),
                "sha256": digest,
            }
    return data
