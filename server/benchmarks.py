"""Daily central bank benchmarks for spot scenarios, separate from investable funds."""

import csv
import io
from concurrent.futures import ThreadPoolExecutor
from datetime import date

from .research import day, fetch_source, number

BIS = "https://raw.githubusercontent.com/datasets/central-bank-policy-rates/HEAD/data/daily.csv"
SORA = "https://raw.githubusercontent.com/numbers-sg/data/main/datasets/sora/sora.csv"
SOURCES = {"bis": ("BIS · WS_CBPOL", BIS), "sora": ("MAS · SORA", SORA)}
# The BIS reference area for the euro area is XM. These are historical
# national series, not necessarily the deposit rate or an overnight cash yield.
AREAS = {
    "USD": ("US", "United States", "美国"),
    "EUR": ("XM", "Euro area", "欧元区"),
    "CNY": ("CN", "China", "中国"),
    "GBP": ("GB", "United Kingdom", "英国"),
    "JPY": ("JP", "Japan", "日本"),
    "CHF": ("CH", "Switzerland", "瑞士"),
    "CAD": ("CA", "Canada", "加拿大"),
    "AUD": ("AU", "Australia", "澳大利亚"),
    "NZD": ("NZ", "New Zealand", "新西兰"),
    "NOK": ("NO", "Norway", "挪威"),
    "SEK": ("SE", "Sweden", "瑞典"),
    "HKD": ("HK", "Hong Kong SAR", "香港"),
}
NAMES = {c: f"{c} · {area}政策利率" for c, (_, _, area) in AREAS.items()}
NAMES["SGD"] = "SGD · 新加坡隔夜利率 SORA"
START = "2020-01-01"
MAX_AGE = 7


def split_bis(raw):
    reader = csv.reader(io.StringIO(raw.decode("utf-8-sig")))
    if next(reader, []) != ["date", "country_code", "country", "rate"]:
        raise ValueError("BIS 字段变化")
    groups = {area: [] for area, _, _ in AREAS.values()}
    for d, area, name, rate in reader:
        if d >= START and area in groups:
            groups[area].append((d, name, rate))
    return groups


def policy(rows, currency, today):
    result = {}
    for d, name, rate in rows:
        if name != AREAS[currency][1]:
            raise ValueError("经济体代码与名称不符")
        day(d, today)
        if d in result:
            raise ValueError("政策利率日期重复")
        result[d] = number(rate, -5, 30)
    return result


def sora(raw, today):
    # Only a published fixing can be used. Index by publication date, retaining
    # the underlying value date separately for the source preview and export.
    rates, dates = {}, {}
    seen = set()
    for row in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        d, release = row["value_date"], row["publication_date"]
        if release < START:
            continue
        if day(release, today) <= day(d, today) or release in rates or d in seen:
            raise ValueError("SORA 计息日或公布日异常")
        seen.add(d)
        rates[release] = number(row["sora_pct"], -5, 30)
        dates[release] = d
    return rates, dates


def refresh(previous, today):
    old = previous or {}
    data = {"series": {}, "reports": {}, "soraDates": {}}
    with ThreadPoolExecutor(2) as pool:
        downloads = {
            k: pool.submit(fetch_source, k, SOURCES, 26_000_000) for k in SOURCES
        }
    groups = None
    for currency, name in NAMES.items():
        sg = currency == "SGD"
        key = "sora" if sg else "bis"
        raw, digest, error = downloads[key].result()
        prior = old.get("series", {}).get(currency, {})
        try:
            if error:
                raise ValueError(error)
            if sg:
                values, dates = sora(raw, today)
            else:
                if groups is None:
                    groups = split_bis(raw)
                values = policy(groups[AREAS[currency][0]], currency, today)
            if len(values) < 180:
                raise ValueError("利率观测不足 180 条")
            if prior and (max(values) < max(prior) or len(values) < len(prior) * 0.95):
                raise ValueError("日期倒退或历史缩短")
            if sg:
                data["soraDates"] = dates
        except (KeyError, TypeError, ValueError, OverflowError, csv.Error) as exc:
            values = prior
            error = error or "利率核验失败 · " + str(exc)[:65]
            digest = old.get("reports", {}).get(currency, {}).get("sha256")
            if sg:
                data["soraDates"] = old.get("soraDates", {})
        last = max(values, default=None)
        if error:
            state = "缓存" if values else "不可用"
        elif (today - date.fromisoformat(last)).days > MAX_AGE:
            state = "已过期"
        else:
            state = "格式通过"
        data["series"][currency] = values
        data["reports"][currency] = {
            "name": name,
            "url": SOURCES[key][1],
            "kind": "sora" if sg else "policy",
            "state": state,
            "error": error,
            "first": min(values, default=None),
            "last": last,
            "count": len(values),
            "sha256": digest,
        }
    return data


def product(snapshot, currency):
    values = snapshot.get("benchmarks", {}).get("series", {}).get(currency, {})
    if not values or currency not in NAMES:
        raise ValueError(
            f"当前快照没有 {currency} 基准利率，请刷新数据或选择其他收益方式"
        )
    return {
        "currency": currency,
        "name": NAMES[currency] + "（估算）",
        "kind": "sora" if currency == "SGD" else "policy",
        "rows": [{"day": d, "rate": values[d]} for d in sorted(values)],
    }
