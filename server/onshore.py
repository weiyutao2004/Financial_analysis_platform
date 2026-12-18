"""Onshore quotes and extended CNY fund history, isolated from USD/CNH."""

import csv
import io
import json
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta

from bs4 import BeautifulSoup

from .research import MIRROR, day, fetch_source, number

SOURCES = {
    "h10": (
        "USD/CNY · 美联储 H.10 副本",
        "https://raw.githubusercontent.com/datasets/exchange-rates/HEAD/data/daily.csv",
    ),
    "boc": ("中国银行 · 美元现汇牌价", "https://www.boc.cn/sourcedb/whpj/"),
    **{
        k: (v + " · 长历史", f"https://fund.eastmoney.com/pingzhongdata/{k}.js")
        for k, v in MIRROR.items()
    },
}


def h10(raw, today):
    prices = {}
    for row in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        if (
            row["Country"] != "China"
            or row["Date"] < "2020-01-01"
            or not row["Exchange rate"]
        ):
            continue
        d = row["Date"]
        if day(d, today).weekday() >= 5 or d in prices:
            raise ValueError("日期重复或非工作日")
        prices[d] = number(row["Exchange rate"], 4, 12)
    if len(prices) < 1200:
        raise ValueError("长期参考汇率不足 1200 条")
    return prices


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


def refresh(previous, funds, today):
    old = previous or {}
    data = {"reports": {}, "series": {}}

    def retrieve(k):
        return fetch_source(k, SOURCES, 15_000_000)

    with ThreadPoolExecutor(4) as pool:
        for k, (raw, digest, error) in zip(
            SOURCES, pool.map(retrieve, SOURCES), strict=True
        ):
            prior = old.get("series", {}).get(k, {})
            try:
                if error:
                    raise ValueError(error)
                if k == "h10":
                    rows = h10(raw, today)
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
            elif (today - date.fromisoformat(last)).days > (12 if k == "h10" else 5):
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
