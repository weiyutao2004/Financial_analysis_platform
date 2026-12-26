"""Historical research feeds. No synthetic fallback or continuous-contract execution."""

import csv
import hashlib
import io
import json
import math
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta

import httpx

from .fund_rates import seven_day_fraction

ARCHIVE = "https://raw.githubusercontent.com/robcarver17/pysystemtrade/a62269d27707806ba61f516791b71a9cd14cf268/data/futures/"
FUTURES = ARCHIVE + "multiple_prices_csv/CNH.csv"
SPOT = ARCHIVE + "fx_prices_csv/CNHUSD.csv"
YIELDS = (
    "https://raw.githubusercontent.com/mmfyields/mmf-yields/HEAD/docs/data/yields.csv"
)
ETF = "https://query1.finance.yahoo.com/v8/finance/chart/9096.HK?range=5y&interval=1d&events=div"
CNY = {
    "000198": "天弘余额宝",
    "000359": "易方达易理财货币 A",
    "202301": "南方现金增利货币 A",
}
MIRROR = {
    "000198": CNY["000198"],
    "202301": CNY["202301"],
    "000009": "易方达天天理财货币 A",
    "003474": "南方天天利货币 B",
}
USD = {
    "VMFXX": "Vanguard 联邦货币市场",
    "VUSXX": "Vanguard 美国国债货币市场",
    "TTTXX": "BlackRock Treasury Trust",
    "VMSXX": "Vanguard 市政货币市场",
}
SOURCES = {
    "usd": ("美元货基 · 七日年化", YIELDS),
    "cny": (
        "人民币货基 · 万份收益副本",
        "https://raw.githubusercontent.com/cuilei0705-rgb/fund-observer-h5/HEAD/data/history.json",
    ),
    "9096.HK": ("南方东英美元货币市场 ETF", ETF),
    **{
        k: (
            v,
            f"https://api.fund.eastmoney.com/f10/lsjz?fundCode={k}&pageIndex=1&pageSize=200",
        )
        for k, v in CNY.items()
    },
    "sgx": ("新交所 USD/CNH · 分月", FUTURES),
    "spot": ("CNH/USD · 历史参考", SPOT),
}
ARCHIVE_HASH = {
    "sgx": "9ab4ed00bca9cc0cc1b7e1d7af604fd33e719d101da298b4fb659b29406293c9",
    "spot": "4fb12505f0f78a4675d00c261c1b38119f50f6318fde94e8ec5e567bb858793a",
}


def number(value, low, high):
    if isinstance(value, bool):
        raise TypeError("数值类型错误")
    x = float(value)
    if not math.isfinite(x) or not low <= x <= high:
        raise ValueError("数值缺失或越界")
    return x


def day(value, today):
    dt = date.fromisoformat(value)
    if dt.isoformat() != value or dt > today:
        raise ValueError("日期格式错误或晚于采集日")
    return dt


def fund(name, currency, kind, rows, today):
    rows.sort(key=lambda x: x["day"])
    prev = None
    index = 100
    for r in rows:
        d = day(r["day"], today)
        if d == prev:
            raise ValueError("基金日期重复")
        if kind == "income":
            if prev and (d - prev).days != 1:
                raise ValueError("每日万份收益不连续，请检查假期数据")
            if day(r["published"], today) < d:
                raise ValueError("披露日早于收益日")
            index *= 1 + r["income"] / 10000
            r["index"] = index
        prev = d
    if len(rows) < 2:
        raise ValueError("基金历史不足")
    return {"name": name, "currency": currency, "kind": kind, "rows": rows}


def domestic(code, name, rows, today):
    product = fund(name, "CNY", "domestic", rows, today)
    # A diagnostic on seven-day windows, not an assumption about cash settlement.
    simple = code == "202301"
    diffs = []
    for i in range(6, len(rows)):
        window = rows[i - 6 : i + 1]
        if (
            date.fromisoformat(window[-1]["day"]) - date.fromisoformat(window[0]["day"])
        ).days != 6:
            continue
        implied = seven_day_fraction((r["income"] for r in window), simple)
        diffs.append(abs(window[-1]["rate"] / 100 - implied) * 10000)
    if not diffs or max(diffs) > 1:
        raise ValueError(f"{code} 七日年化复算缺样或偏差超过 1 bp")
    product["check"] = {
        "windows": len(diffs),
        "max": max(diffs),
        "method": "单利" if simple else "复利",
    }
    return product


def parse_funds(key, raw, today):
    if key == "cny":
        obj = json.loads(raw)
        results = {}
        for code, name in MIRROR.items():
            rows = []
            for item in obj[code]["rows"]:
                if "fundCode=" + code not in item["sourceUrl"]:
                    raise ValueError("副本基金代码不一致")
                rows.append(
                    {
                        "day": item["date"],
                        "income": number(item["income"], -50, 100),
                        "rate": number(item["yield7"], -5, 30),
                    }
                )
            results[code] = domestic(code, name, rows, today)
        return results
    if key == "usd":
        groups = defaultdict(list)
        for r in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
            if r["fund"] in USD:
                groups[r["fund"]].append(
                    {"day": r["date"], "rate": number(r["yield"], -5, 30)}
                )
        if any(len(groups[t]) < 250 for t in USD):
            raise ValueError("美元基金历史不足")
        return {
            t: fund(name, "USD", "rate", groups[t], today) for t, name in USD.items()
        }
    if key in CNY:
        obj = json.loads(raw)
        data = obj["Data"]["LSJZList"]
        if len(data) < 7 or str(obj.get("ErrCode", 0)) != "0":
            raise ValueError("货基数据不完整")
        rows = [
            {
                "day": r["FSRQ"],
                "income": number(r["DWJZ"], -50, 100),
                "rate": number(r["LJJZ"], -5, 30),
                "buy": r["SGZT"],
                "sell": r["SHZT"],
            }
            for r in data
        ]
        for row in rows:
            for label in ("buy", "sell"):
                value = row[label]
                if value is not None and (
                    not isinstance(value, str)
                    or len(value) > 60
                    or value.lstrip().startswith(("+", "-", "=", "@"))
                ):
                    raise ValueError("申赎状态字段异常")
        return {key: domestic(key, CNY[key], rows, today)}
    obj = json.loads(raw)["chart"]["result"][0]
    if obj["meta"]["currency"] != "USD" or obj["meta"]["symbol"] != key:
        raise ValueError("ETF 币种或代码错误")
    prices = obj["indicators"]["adjclose"][0]["adjclose"]
    volumes = obj["indicators"]["quote"][0]["volume"]
    rows = []
    for t, p, v in zip(obj["timestamp"], prices, volumes, strict=True):
        if p is None or not v:
            continue
        dt = datetime.fromtimestamp(t, UTC) + timedelta(hours=8)
        if dt.date() >= today:
            continue
        value = number(p, 0.001, 1e6)
        if rows and abs(value / rows[-1]["index"] - 1) > 0.05:
            raise ValueError("ETF 复权价格跳变超过 5%")
        rows.append({"day": dt.date().isoformat(), "index": value})
    return {key: fund(SOURCES[key][0], "USD", "etf", rows, today)}


def parse_archive(futures, spot, today):
    # Both files use a 23:00 marker. Do not join on nearest day or assume an exchange timezone.
    fx = {}

    def eligible(t):
        return (
            t >= "2021-09-17"
            and t.endswith(" 23:00:00")
            and day(t[:10], today).weekday() < 5
        )

    for r in csv.DictReader(io.StringIO(spot.decode())):
        t = r["DATETIME"]
        if eligible(t):
            if t in fx:
                raise ValueError("汇率重复")
            fx[t] = 1 / number(r["PRICE"], 0.08, 0.25)
    quotes = defaultdict(dict)
    for r in csv.DictReader(io.StringIO(futures.decode())):
        t = r["DATETIME"]
        if t < "2021-09-17" or t[11:] > "23:00:00":
            continue
        for field in ("PRICE", "FORWARD"):
            if not r[field]:
                continue
            code = r[field + "_CONTRACT"]
            if len(code) != 8 or not code.endswith("00") or t in quotes[code]:
                raise ValueError("合约月份或时间戳异常")
            quotes[code][t] = number(r[field], 4, 12)
    contracts = {}
    for code, samples in sorted(quotes.items()):
        rows = []
        grouped = defaultdict(list)
        for t, p in sorted(samples.items()):
            d = t[:10]
            grouped[d].append(p)
            if t not in fx or d[:7].replace("-", "") >= code[:6]:
                continue
            if abs(p / fx[t] - 1) > 0.05:
                raise ValueError("期现价格偏离超过 5%")
            intraday = grouped[d]
            rows.append(
                {
                    "day": d,
                    "spot": fx[t],
                    "mark": p,
                    "open": intraday[0],
                    "high": max(intraday),
                    "low": min(intraday),
                    "count": len(intraday),
                }
            )
        if len(rows) >= 5:
            contracts["SGX-" + code[:6]] = rows
    if not contracts:
        raise ValueError("没有重合的期现数据")
    return contracts, fx


def fetch_source(
    key,
    sources=SOURCES,
    limit=None,
    *,
    client=None,
    timeout=12,
    deadline=None,
    retry_after=None,
):
    limit = limit or (30_000_000 if key == "cny" else 6_000_000)
    headers = {"User-Agent": "Mozilla/5.0"}
    if key in CNY:
        headers["Referer"] = f"https://fundf10.eastmoney.com/jjjz_{key}.html"
    try:
        with (client or httpx).stream(
            "GET", sources[key][1], headers=headers, timeout=timeout
        ) as response:
            response.raise_for_status()
            buf = bytearray()
            for block in response.iter_bytes():
                if deadline and time.monotonic() >= deadline:
                    return b"", None, "采集超时"
                buf.extend(block)
                if len(buf) > limit:
                    raise ValueError(f"数据超过 {limit / 1e6:g} MB")
            raw = bytes(buf)
            digest = hashlib.sha256(raw).hexdigest()
            if key in ARCHIVE_HASH and digest != ARCHIVE_HASH[key]:
                raise ValueError("历史档案哈希不符")
            return raw, digest, ""
    except httpx.ProxyError as e:
        error = "代理拒绝访问（403）" if "403" in str(e) else "代理连接失败"
    except httpx.HTTPStatusError as e:
        if retry_after is not None and e.response.status_code in (429, 503):
            retry_after(e.response.headers.get("Retry-After", ""))
        error = f"HTTP {e.response.status_code}"
    except httpx.HTTPError as e:
        error = type(e).__name__
    except ValueError as e:
        error = str(e)
    return b"", None, error


def refresh_research(previous, today):
    old = previous or {}
    funds = old.get("funds", {}).copy()
    # Keep alternate vendors' observations for source-specific previews and exports.
    by_source = {k: dict(v) for k, v in old.get("alternateFunds", {}).items()}
    for code, product in funds.items():
        if vendor := product.get("source"):
            by_source.setdefault(vendor, {})[code] = product
    contracts = old.get("contracts", {})
    spot = old.get("spot", {})
    reports = {}
    with ThreadPoolExecutor(5) as pool:
        batches = dict(zip(SOURCES, pool.map(fetch_source, SOURCES), strict=True))

    def report(k, error, dates, count):
        prior = old.get("reports", {}).get(k, {})
        last = max(dates, default=None)
        if error:
            state = "缓存" if prior.get("count") else "不可用"
        elif k in ARCHIVE_HASH:
            state = "历史档案"
        else:
            state = (
                "已过期" if (today - date.fromisoformat(last)).days > 5 else "格式通过"
            )
        reports[k] = {
            "name": SOURCES[k][0],
            "url": SOURCES[k][1],
            "error": error,
            "state": state,
            "sha256": prior.get("sha256") if error else batches[k][1],
            "count": prior.get("count", 0) if error else count,
            "last": prior.get("last") if error else last,
        }

    errors = (
        KeyError,
        ValueError,
        IndexError,
        TypeError,
        AttributeError,
        OverflowError,
        OSError,
        csv.Error,
    )
    for key, (raw, _, err) in batches.items():
        if key in ARCHIVE_HASH:
            continue
        try:
            if err:
                raise ValueError(err)
            parsed = parse_funds(key, raw, today)
            for code, v in parsed.items():
                v["source"] = key
                prior = by_source.get(key, {}).get(code, {}).get("rows", [])
                if prior and (
                    v["rows"][-1]["day"] < prior[-1]["day"]
                    or len(v["rows"]) < len(prior) * 0.9
                ):
                    raise ValueError("历史缩短或日期倒退")
            dates = [r["day"] for f in parsed.values() for r in f["rows"]]
            report(key, "", dates, len(dates))
            by_source[key] = parsed
            for code, product in parsed.items():
                previous_rows = funds.get(code, {}).get("rows", [])
                if (
                    not previous_rows
                    or product["rows"][-1]["day"] >= previous_rows[-1]["day"]
                ):
                    funds[code] = product
        except errors as exc:
            report(key, err or f"解析异常 · {str(exc)[:75]}", [], 0)
    try:
        if any(batches[k][2] for k in ARCHIVE_HASH):
            raise ValueError("配套档案不可用")
        contracts, fx = parse_archive(batches["sgx"][0], batches["spot"][0], today)
        dates = [r["day"] for rows in contracts.values() for r in rows]
        spot = {t[:10]: p for t, p in fx.items()}
        report("sgx", "", dates, len(dates))
        report("spot", "", [t[:10] for t in fx], len(fx))
    except errors as exc:
        for k in ARCHIVE_HASH:
            report(k, batches[k][2] or str(exc)[:75], [], 0)
    # Do not duplicate the active fund history in large JSON snapshots.
    for code, product in funds.items():
        if vendor := product.get("source"):
            by_source[vendor].pop(code, None)
    return {
        "funds": funds,
        "alternateFunds": {k: v for k, v in by_source.items() if v},
        "contracts": contracts,
        "spot": spot,
        "reports": reports,
    }
