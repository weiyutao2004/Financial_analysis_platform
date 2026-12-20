"""Fetch independent feeds. Reject suspect batches without replacing a good vintage."""

import csv
import hashlib
import json
import math
import ssl
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from io import StringIO
from statistics import mean

import httpx
from bs4 import BeautifulSoup
from defusedxml import ElementTree

TENORS = [1, 2, 3, 5, 7, 10, 20, 30]
CN = "https://raw.githubusercontent.com/roll820724-crypto/bond-yield-curve/HEAD/"
FX = "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/"
FEEDS = {
    "cn": ("中国国债 · 到期", CN + "data_gov_ytm.json"),
    "cdb": ("国开债 · 到期", CN + "data_cdb_ytm.json"),
    "zero": ("中国国债 · 即期", CN + "data.json"),
    "us": (
        "美国国债 · 平价",
        "https://raw.githubusercontent.com/ianwinsemius/bondelier/HEAD/data/treasury.json",
    ),
    "monthly": (
        "美联储 GS10 · 月均",
        "https://raw.githubusercontent.com/datasets/bond-yields-us-10y/master/data/monthly.csv",
    ),
    "fx": ("美元兑离岸人民币", FX + "usd.json"),
    "inverse": ("离岸人民币兑美元", FX + "cnh.json"),
    "treasury": (
        "美国财政部 · 直连",
        "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml",
    ),
    "china": (
        "中债 · 直连",
        "https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/historyQuery",
    ),
}
CURVES = {"cn", "cdb", "zero", "us", "treasury"}
MAX_ROWS = 760


def parse(key, raw):
    if key == "monthly":
        return [
            (r["Date"], [float(r["Rate"])])
            for r in csv.DictReader(StringIO(raw.decode("utf-8-sig")))
        ]
    if key == "treasury":
        root = ElementTree.fromstring(raw)
        result = []
        for row in root.findall(".//{*}properties"):
            fields = {e.tag.split("}")[-1]: e.text for e in row}
            result.append(
                (
                    fields["NEW_DATE"][:10],
                    [float(fields[f"BC_{t}YEAR"]) for t in TENORS],
                )
            )
        return result
    if key == "china":
        result = []
        for tr in BeautifulSoup(raw, "html.parser").select("tr"):
            fields = [c.get_text(strip=True) for c in tr.find_all("td")]
            if len(fields) == 10 and fields[0] == "中债国债收益率曲线":
                result.append(
                    (fields[1], [float(fields[i]) for i in [4, 5, 6, 7, 8, 9]])
                )
        return result
    obj = json.loads(raw)
    if key in ("fx", "inverse"):
        rate = obj["usd"]["cnh"] if key == "fx" else obj["cnh"]["usd"]
        return [(obj["date"], [rate])]
    names, values = ("tenors", "values") if key == "us" else ("terms", "rows")
    terms = obj[names]
    if len(terms) != len(set(terms)):
        raise ValueError("期限重复")
    idx = [terms.index(f"{n}Y") for n in TENORS]
    return [
        (d, [v[i] for i in idx]) for d, v in zip(obj["dates"], obj[values], strict=True)
    ][-MAX_ROWS:]


def validate(key, rows, today):
    if not rows:
        raise ValueError("数据为空")
    days = [date.fromisoformat(d) for d, _ in rows]
    if len(set(days)) != len(days):
        raise ValueError("观测日期重复")
    if any(d != d_iso.isoformat() for (d, _), d_iso in zip(rows, days)):
        raise ValueError("日期格式错误")
    if max(days) > today:
        raise ValueError("包含未来日期")
    rows = sorted(rows)
    if key in {"cn", "zero", "cdb", "us"} and len(rows) < 250:
        raise ValueError("有效历史不足 250 期")
    low, high = {"fx": (3, 15), "inverse": (0.06, 0.34)}.get(key, (-5, 30))
    width = len(TENORS) if key in CURVES else 6 if key == "china" else 1
    for d, values in rows:
        if len(values) != width or any(
            type(v) not in (int, float) or not math.isfinite(v) or not low < v < high
            for v in values
        ):
            raise ValueError(f"{d} 字段缺失或数值越界")
    if (
        key in CURVES | {"china"}
        and len(rows) > 1
        and any(abs(a - b) > 1.0 for a, b in zip(rows[-1][1], rows[-2][1]))
    ):
        raise ValueError("最新变动超过 100 bp，待复核")
    return dict(rows[-MAX_ROWS:])


def fx_url(key, day):
    return FEEDS[key][1].replace("@latest", f"@{day.year}.{day.month}.{day.day}")


def fetch(key, today, observation=None):
    name, url = FEEDS[key]
    params = {}
    if key in ("fx", "inverse"):
        observation = observation or today - timedelta(days=1)
        url = fx_url(key, observation)
    if key == "treasury":
        params = {
            "data": "daily_treasury_yield_curve",
            "field_tdr_date_value": today.year,
        }
    if key == "china":
        params = {
            "startDate": (today - timedelta(days=14)).isoformat(),
            "endDate": today.isoformat(),
            "gjqx": 0,
            "qxId": "ycqx",
            "locale": "cn_ZH",
        }
    info = {"name": name, "url": str(httpx.URL(url, params=params))}
    try:
        with httpx.stream(
            "GET",
            url,
            params=params,
            timeout=15,
            follow_redirects=True,
            verify=ssl.create_default_context(),
        ) as response:
            response.raise_for_status()
            raw = bytearray()
            for chunk in response.iter_bytes():
                raw.extend(chunk)
                if len(raw) > 12_000_000:
                    raise ValueError("文件超出长度限制")
        info["sha256"] = hashlib.sha256(raw).hexdigest()
        rows = validate(key, parse(key, bytes(raw)), today)
        if observation and observation.isoformat() not in rows:
            raise ValueError("汇率日期与请求日期不符")
        return rows, info
    except httpx.ProxyError as exc:
        error = "代理拒绝访问（403）" if "403" in str(exc) else "网络代理无法连接"
    except httpx.HTTPStatusError as exc:
        error = f"HTTP {exc.response.status_code}"
    except httpx.HTTPError as exc:
        error = f"连接失败 · {type(exc).__name__}"
    except (ValueError, KeyError, IndexError, TypeError, ElementTree.ParseError) as exc:
        error = f"校验失败 · {str(exc)[:90]}"
    return {}, dict(info, error=error)


def cross_checks(series):
    checks = []

    def compare(name, diffs, limit):
        if diffs:
            checks.append(
                {
                    "name": name,
                    "n": len(diffs),
                    "max": round(max(diffs), 4),
                    "mean": round(mean(diffs), 4),
                    "limit": limit,
                    "ok": max(diffs) <= limit,
                }
            )

    for a, b, indices, title in [
        ("us", "treasury", range(8), "美国财政部与美债副本"),
        ("cn", "china", [0, 2, 3, 4, 5, 7], "中债与国债副本"),
    ]:
        common = sorted(series[a].keys() & series[b].keys())[-20:]
        compare(
            title,
            [
                abs(series[a][day][i] - series[b][day][j]) * 100
                for day in common
                for j, i in enumerate(indices)
            ],
            1,
        )
    diffs = []
    for day, v in sorted(series["monthly"].items())[-12:]:
        vals = [r[5] for d, r in series["us"].items() if d[:7] == day[:7]]
        if len(vals) >= 18:
            diffs.append(abs(mean(vals) - v[0]) * 100)
    compare("美债 10Y 日均与 GS10 月均", diffs, 1)
    common = series["fx"].keys() & series["inverse"].keys()
    compare(
        "USD/CNH 同源正反向一致性",
        [abs(series["fx"][d][0] * series["inverse"][d][0] - 1) * 10000 for d in common],
        0.1,
    )
    return checks


def fx_history(today, rows):
    # Last weekday snapshots. These are reference prices, not settlement calendars.
    day = today.replace(day=1)
    targets = []
    window = set()
    for _ in range(25):
        day -= timedelta(days=1)
        target = day - timedelta(days=max(0, day.weekday() - 4))
        window.add(target.isoformat())
        if target.isoformat() not in rows:
            targets.append(target)
        day = day.replace(day=1)
    with ThreadPoolExecutor(max_workers=3) as pool:
        for data, _ in pool.map(lambda d: fetch("fx", today, d), targets):
            rows.update(data)
    return {d: rows[d] for d in sorted(window) if d in rows}


def recent_fx(today, rows, days=14):
    """Backfill missing *dated* public CNH marks, never infer a daily rate."""
    targets = [
        today - timedelta(days=i)
        for i in range(2, days + 1)
        if str(today - timedelta(days=i)) not in rows
    ]
    if not targets:
        return rows
    out = rows.copy()
    with ThreadPoolExecutor(max_workers=3) as pool:
        for batch, _ in pool.map(lambda d: fetch("fx", today, d), targets):
            out.update(batch)
    return dict(sorted(out.items())[-MAX_ROWS:])


def refresh(previous=None):
    now = datetime.now(UTC)
    previous = previous or {}
    series = {}
    reports = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = pool.map(lambda k: fetch(k, now.date()), FEEDS)
        for key, (data, info) in zip(FEEDS, results):
            old = previous.get("series", {}).get(key, {})
            if (
                key in {"cn", "cdb", "us", "zero"}
                and old
                and data
                and len(data) < len(old) * 0.95
            ):
                info["error"] = "数据批次缩减超过 5%"
            if old and data and max(data) < max(old):
                info["error"] = "最新观测日期倒退"
            if old and key in {"fx", "inverse"} and data and "error" not in info:
                data = dict(sorted((old | data).items())[-MAX_ROWS:])
            if key == "fx" and data and not info.get("error"):
                data = recent_fx(now.date(), data)
            if info.get("error"):
                data = old
                info["sha256"] = previous.get("reports", {}).get(key, {}).get("sha256")
            last = max(data, default=None)
            age = (now.date() - date.fromisoformat(last)).days if last else None
            stale = age is not None and age > (70 if key == "monthly" else 5)
            state = (
                ("缓存" if data else "不可用")
                if info.get("error")
                else "已过期"
                if stale
                else "已校验"
            )
            reports[key] = dict(
                info, count=len(data), last=last, state=state, age=age, stale=stale
            )
            series[key] = data
    history = fx_history(now.date(), previous.get("history", {}).copy())
    return {
        "history": history,
        "asof": now.isoformat(),
        "tenors": TENORS,
        "series": series,
        "reports": reports,
        "checks": cross_checks(series),
    }
