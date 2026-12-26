"""Supplementary market series. Values in %, bp or USD, never synthetic yields.

US rating and investment-grade maturity indexes are independent universes.
Store immutable publication vintages in the existing market snapshot transaction.
"""

import csv
import hashlib
import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path

from .research import day, fetch_source, number

RAW = "https://raw.githubusercontent.com/"
BOND = RAW + "ianwinsemius/bondelier/HEAD/data/"
TAPE = RAW + "as1mplify/credit-tape/HEAD/public/data/"
REPLICA = RAW + "cassem96-arch/corporate-credit-spreads-monitor/HEAD/data/raw/"
FRED = "https://fred.stlouisfed.org/graph/fredgraph.csv?id="
RATINGS = {
    "IG": "BAMLC0A0CM",
    "AAA": "BAMLC0A1CAAA",
    "AA": "BAMLC0A2CAA",
    "A": "BAMLC0A3CA",
    "BBB": "BAMLC0A4CBBB",
    "HY": "BAMLH0A0HYM2",
    "BB": "BAMLH0A1HYBB",
    "B": "BAMLH0A2HYB",
    "CCC及以下": "BAMLH0A3HYC",
}
BUCKETS = {
    "1–3 年": "BAMLC1A0C13Y",
    "3–5 年": "BAMLC2A0C35Y",
    "5–7 年": "BAMLC3A0C57Y",
    "7–10 年": "BAMLC4A0C710Y",
    "10–15 年": "BAMLC7A0C1015Y",
    "15 年以上": "BAMLC8A0C15PY",
}
CASH = RAW + "qqjjtt/market-dashboard/HEAD/db/daily.csv"
MONEY = {
    "DR007": "dr007",
    "Shibor ON": "shibor_on",
    "Shibor 1W": "shibor_1w",
    "Shibor 1Y": "shibor_1y",
}
NY = "https://markets.newyorkfed.org/api/rates/"
REAL = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_real_yield_curve&field_tdr_date_value=all"
LPR = "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_RATE&pageSize=200&columns=ALL"
ETF = ("SHY", "IEF", "TLT", "LQD", "HYG")
TIPS = (5, 7, 10, 20, 30)


@dataclass(frozen=True)
class Spec:
    group: str
    label: str
    unit: str
    urls: tuple[str, ...]
    limit: int = 6

    @property
    def name(self):
        return self.group + " · " + self.label


def enabled():
    return (
        os.getenv("BOND_ICE_ENABLED", "0" if os.getenv("BOND_PUBLIC") == "1" else "1")
        == "1"
    )


def catalog(ice: bool):
    specs = {}
    if ice:
        for tier, basket in [("评级", RATINGS), ("期限", BUCKETS)]:
            for label, code in basket.items():
                for suffix, kind, unit in [
                    ("", "OAS", "bp"),
                    ("EY", "有效收益率", "%"),
                ]:
                    k = code + suffix
                    urls = (FRED + k,)
                    if (not suffix and tier == "评级") or k == "BAMLH0A0HYM2EY":
                        urls += (TAPE + k + ".json",)
                    if k in (
                        "BAMLC0A0CM",
                        "BAMLC0A4CBBB",
                        "BAMLH0A0HYM2",
                        "BAMLH0A3HYC",
                    ):
                        urls += (REPLICA + k + ".csv",)
                    specs[k] = Spec(
                        "美国公司债" + tier + " · " + kind, label, unit, urls
                    )
    for n in TIPS:
        specs["TIPS" + str(n)] = Spec(
            "美国实际利率", str(n) + " 年", "%", (REAL, BOND + "treasury_real.json")
        )
    for k, area in [("SOFR", "secured"), ("EFFR", "unsecured")]:
        specs[k] = Spec(
            "美国货币市场",
            k,
            "%",
            (
                NY + area + "/" + k.lower() + "/search.json?startDate=2020-01-01",
                BOND + "indicators.json",
            ),
        )
    for k, name in [("DFEDTARU", "联邦基金目标上限"), ("DFEDTARL", "联邦基金目标下限")]:
        specs[k] = Spec("美国货币市场", name, "%", (FRED + k,))
    for k in (*MONEY, "R007"):
        specs[k] = Spec("中国货币市场", k, "%", (CASH,))
    for k in ("LPR1Y", "LPR5Y"):
        specs[k] = Spec(
            "中国货币市场",
            k,
            "%",
            (LPR, RAW + "ericxuzhesheng/China-US-Rate-Mechanism/HEAD/data/cn_lpr.csv"),
            35,
        )
    specs["OMO7"] = Spec(
        "中国货币市场",
        "7 天逆回购",
        "%",
        (RAW + "KStephenyang/reverse-repo-calendar/HEAD/docs/data.json",),
    )
    for k in ETF:
        urls = (
            "https://query1.finance.yahoo.com/v8/finance/chart/"
            + k
            + "?range=5y&interval=1d",
        )
        if k in ("SHY", "IEF", "TLT"):
            urls += (
                RAW
                + "135-github/global-flow-radar/HEAD/docs/data/history/"
                + k
                + ".json",
            )
        specs[k] = Spec("美国债券 ETF", k, "USD", urls)
    return specs


def csv_rows(content):
    return csv.DictReader(io.StringIO(content.decode("utf-8-sig")))


def raw_pairs(raw, k, url, spec):
    if url == "file" or url.startswith((FRED, REPLICA)):
        reader = csv_rows(raw)
        if (
            not reader.fieldnames
            or reader.fieldnames[0] not in ("observation_date", "DATE", "date")
            or k not in reader.fieldnames
        ):
            raise ValueError("序列代码不符")
        for row in reader:
            x = row[k]
            if x not in ("", "."):
                yield (
                    row[reader.fieldnames[0]],
                    float(x)
                    * (
                        100
                        if url.startswith((FRED, REPLICA)) and spec.unit == "bp"
                        else 1
                    ),
                )
    elif url.startswith(TAPE):
        doc = json.loads(raw)
        if doc["id"] != k or doc["unit"] != "bps":
            raise ValueError("指数代码或单位不符")
        for stamp, x in doc["observations"]:
            if type(stamp) != int or stamp % 86400000:
                raise ValueError("日期错误")
            yield (
                str(datetime.fromtimestamp(stamp / 1000, UTC).date()),
                x if spec.unit == "bp" else number(x, -1000, 10000) / 100,
            )
    elif url == REAL:
        from defusedxml import ElementTree

        for row in ElementTree.fromstring(raw).findall(".//{*}properties"):
            cols = {e.tag.split("}")[-1]: e.text for e in row}
            yield cols["NEW_DATE"][:10], cols["TC_" + k[4:] + "YEAR"]
    elif k.startswith("TIPS"):
        doc = json.loads(raw)
        i = doc["tenors"].index(k[4:] + "Y")
        for d, x in zip(doc["dates"], doc["values"], strict=True):
            if x[i] is not None:
                yield d, x[i]
    elif k in ("SOFR", "EFFR"):
        if url.startswith(NY):
            for obs in json.loads(raw)["refRates"]:
                if obs["type"] != k:
                    raise ValueError("隔夜利率代码不符")
                yield obs["effectiveDate"], obs["percentRate"]
        else:
            r = json.loads(raw)["series"][k]
            if r["unit"] != "%":
                raise ValueError("利率单位不符")
            yield from zip(r["dates"], r["values"], strict=True)
    elif url == CASH:
        series = {}
        for row in csv_rows(raw):
            key = row["key"]
            if key not in (
                "liquidity.macro." + MONEY.get(k, "dr007") + ".value",
                "liquidity.macro.r007_dr007.value",
            ):
                continue
            d = datetime.strptime(row["trade_date"], "%Y%m%d").date().isoformat()
            pair = series.setdefault(d, {})
            if key in pair:
                raise ValueError("重复利率")
            pair[key] = float(row["value"])
        for d, pair in series.items():
            value = pair.get("liquidity.macro." + MONEY.get(k, "dr007") + ".value")
            if value is None:
                continue
            if k == "R007":
                if "liquidity.macro.r007_dr007.value" not in pair:
                    continue
                value = round(value + pair["liquidity.macro.r007_dr007.value"] / 100, 6)
            yield d, value
    elif k.startswith("LPR"):
        rows = json.loads(raw)["result"]["data"] if url == LPR else csv_rows(raw)
        for r in rows:
            if r[k] not in ("", None):
                yield r["TRADE_DATE"][:10], r[k]
    elif k == "OMO7":
        for r in json.loads(raw)["reverse_repo"]["records"]:
            if r["term"] == 7:
                yield r["date"], r["rate"]
    elif k in ETF:
        obj = json.loads(raw)
        if url.startswith(RAW):
            if obj["symbol"] != k:
                raise ValueError("ETF 代码不符")
            i = obj["fields"].index("close")
            for row in obj["bars"]:
                yield row[0], row[i]
        else:
            r = obj["chart"]["result"][0]
            if r["meta"]["symbol"] != k or r["meta"]["currency"] != "USD":
                raise ValueError("ETF 代码或币种不符")
            for stamp, value in zip(
                r["timestamp"], r["indicators"]["quote"][0]["close"], strict=True
            ):
                if value is not None:
                    yield (
                        datetime.fromtimestamp(stamp, UTC).date().isoformat(),
                        round(value, 6),
                    )


def parse(raw, k, url, spec, today):
    rows = {}
    for d, x in raw_pairs(raw, k, url, spec):
        day(d, today)
        if d < "2020-01-01":
            continue
        if d in rows:
            raise ValueError("日期重复")
        lo, hi = {"%": (-10, 100), "bp": (-500, 10000), "USD": (0.001, 100000)}[
            spec.unit
        ]
        rows[d] = round(number(x, lo, hi), 6)
    if len(rows) < (1 if url == "file" else 10):
        raise ValueError("观测不足")
    return rows


def refresh(previous, today, folder: Path, ice=None):
    from xml.etree.ElementTree import ParseError

    old = previous or {}
    specs = catalog(enabled() if ice is None else ice)
    result = {
        "series": {},
        "reports": {},
        "ice": any(k.startswith("BAML") for k in specs),
    }
    files = {
        k: folder / (k + ".csv") for k in specs if (folder / (k + ".csv")).is_file()
    }

    def load(url):
        return fetch_source("rate", {"rate": ("", url)}, limit=15_000_000)

    urls = list(
        dict.fromkeys(url for k, s in specs.items() if k not in files for url in s.urls)
    )
    with ThreadPoolExecutor(8) as pool:
        bodies = dict(zip(urls, pool.map(load, urls), strict=True))
    for k, s in specs.items():
        prior = old.get("series", {}).get(k, {})
        meta = old.get("reports", {}).get(k, {})
        best = None
        checks = {}
        errors = []
        for url in ("file",) if k in files else s.urls:
            try:
                if url == "file":
                    if files[k].stat().st_size > 6000000:
                        raise ValueError("文件过大")
                    data = files[k].read_bytes()
                    digest = hashlib.sha256(data).hexdigest()
                else:
                    data, digest, error = bodies[url]
                    if error:
                        errors.append(error)
                        continue
                batch = parse(data, k, url, s, today)
                if k.startswith("BAML"):
                    checks[url] = batch
                first, end = min(batch), max(batch)
                if prior and end < max(prior):
                    raise ValueError("最新日期倒退")
                overlap = [d for d in prior if d >= first]
                if (
                    url != "file"
                    and prior
                    and (
                        not overlap
                        or len(batch.keys() & prior.keys()) < 0.95 * len(overlap)
                    )
                ):
                    raise ValueError("重叠历史缺失")
                if not best or end > best[0]:
                    best = (end, batch, digest, url)
            except (
                ValueError,
                TypeError,
                IndexError,
                KeyError,
                OSError,
                AttributeError,
                OverflowError,
                RecursionError,
                csv.Error,
                ParseError,
            ) as exc:
                errors.append(type(exc).__name__ + " · " + str(exc)[:65])
        # Compare identical series and dates, never proxy one rating or maturity with another.
        checked = conflicts = 0
        if best and len(checks) > 1:
            _, primary, _, selected = best
            for peer, peer_rows in checks.items():
                if peer == selected:
                    continue
                shared = primary.keys() & peer_rows.keys()
                checked += len(shared)
                conflicts += sum(primary[d] != peer_rows[d] for d in shared)
            if conflicts and selected.startswith(RAW):
                errors.insert(0, f"同日指数值不一致 {conflicts} 处，待核对")
                best = None
        if best:
            end, batch, digest, url = best
            rows = dict(sorted((prior | batch).items()))
            source = (
                "本地 CSV"
                if url == "file"
                else "公开副本"
                if url.startswith(RAW)
                else "直连"
            )
            state = (
                "已过期"
                if (today - date.fromisoformat(end)).days > s.limit
                else "格式通过"
            )
            error = ""
        else:
            rows = prior
            url = meta.get("url", s.urls[0])
            source = meta.get("source", "未取得")
            digest = meta.get("sha256")
            state = "缓存" if prior else "不可用"
            error = " / ".join(dict.fromkeys(errors))[:160] or "缺少序列"
        result["series"][k] = rows
        result["reports"][k] = {
            "name": s.name,
            "group": s.group,
            "label": s.label,
            "unit": s.unit,
            "url": url if url != "file" else s.urls[0],
            "source": source,
            "count": len(rows),
            "first": min(rows, default=None),
            "last": max(rows, default=None),
            "state": state,
            "error": error,
            "sha256": digest,
            "limit": s.limit,
            "checked": checked,
            "conflicts": conflicts,
            "fallback": errors[0] if best and errors and url.startswith(RAW) else "",
            "gaps": 0,
        }
    # Calendar peers are only a diagnostic. Never infer absent observations from another index.
    for group in {s.group for s in specs.values()}:
        keys = [k for k, s in specs.items() if s.group == group and result["series"][k]]
        if len(keys) < 2 or group in ("中国货币市场", "美国货币市场"):
            continue
        dates = set().union(*(result["series"][k] for k in keys))
        for k in keys:
            meta = result["reports"][k]
            gaps = [
                d
                for d in dates
                if meta["first"] <= d <= meta["last"] and d not in result["series"][k]
            ]
            meta["gaps"] = len(gaps)
            meta["latestGap"] = max(gaps, default=None)
    return result


def visible(panel):
    """An operator can turn ICE publication off even for archived snapshots."""
    if enabled():
        return panel
    return {
        "ice": False,
        **{
            key: {
                k: v for k, v in panel.get(key, {}).items() if not k.startswith("BAML")
            }
            for key in ("series", "reports")
        },
    }


def research_panel(m):
    """A strictly additive SDK response, separate from the pinned backtest factors."""
    extra = m.get("rates") or {}
    series = dict(extra.get("series", {}))
    info = {
        k: {
            attr: meta[attr]
            for attr in ("name", "unit", "group", "source")
            if attr in meta
        }
        for k, meta in extra.get("reports", {}).items()
    }

    def put(code, name, rows, unit="%"):
        if rows:
            series[code] = rows
            info[code] = {"name": name, "unit": unit}

    def column(src, i):
        return {
            d: row[i] for d, row in src.items() if i < len(row) and row[i] is not None
        }

    def delta(a, b):
        return {d: round((v - b[d]) * 100, 6) for d, v in a.items() if d in b}

    for i, t in enumerate(m.get("tenors", [])):
        for c, name in (("cn", "中国国债"), ("us", "美国国债"), ("cdb", "国开债")):
            key = c.upper() + ("_GOV" if c != "cdb" else "")
            put(
                f"{key}_{t}Y",
                f"{name} · {t} 年",
                column(m.get("series", {}).get(c, {}), i),
            )
        put(
            f"US_CN_{t}Y_BP",
            f"美债 − 中债 · {t} 年",
            delta(series.get(f"US_GOV_{t}Y", {}), series.get(f"CN_GOV_{t}Y", {})),
            "bp",
        )
    for code, name in (("CN", "中国"), ("US", "美国")):
        put(
            code + "_10Y_2Y_BP",
            name + " · 10 年减 2 年",
            delta(series.get(code + "_GOV_10Y", {}), series.get(code + "_GOV_2Y", {})),
            "bp",
        )
    credit = m.get("credit") or {}
    curves = credit.get("series", {})
    for i, t in enumerate(credit.get("tenors", [])):
        for grade in ("AAA", "AA+", "AA", "AA−", "A+", "A"):
            values = column(curves.get(grade, {}), i)
            key = f"CN_{grade.replace('−', '-')}_{t}Y"
            label = f"中国企业债 {grade} · {t} 年"
            put(key, label, values)
            for base, suffix in (("国债", "_BP"), ("国开债", "_CDB_BP")):
                put(
                    key + suffix,
                    label + " 对" + base,
                    delta(values, column(curves.get(base, {}), i)),
                    "bp",
                )
    for k in ("CNY", "USD"):
        put(
            "POLICY_" + k,
            "BIS · " + k,
            m.get("benchmarks", {}).get("series", {}).get(k, {}),
        )
    put(
        "USD_CNY",
        "USD/CNY · H.10",
        {
            d: v
            for d, v in m.get("onshore", {}).get("series", {}).get("h10", {}).items()
            if v is not None
        },
        "CNY",
    )
    return {"catalog": info, "series": series}


def advisor_data(m):
    """Only include final dated observations, never all historical rows in a prompt."""
    extra = m.get("rates") or {}
    rows = {}
    for k, meta in extra.get("reports", {}).items():
        values = extra["series"].get(k)
        if values and meta["unit"] != "USD":
            d = max(values)
            rows[meta["name"]] = [
                d,
                values[d],
                meta["unit"],
                meta["state"],
                meta["source"],
            ]
    if not rows:
        return {}
    curves = m.get("series", {})
    cn, us = curves.get("cn", {}), curves.get("us", {})
    common = max(cn.keys() & us.keys(), default=None)
    result = {}
    if common:
        result["同期限美债减中债bp"] = {
            "日期": common,
            "期限年": m["tenors"],
            "利差": [
                round((a - b) * 100, 4) if a is not None and b is not None else None
                for a, b in zip(us[common], cn[common], strict=True)
            ],
        }
    return {
        **result,
        "利率补充（日期、数值、单位、采集状态、来源）": rows,
        "比较口径": "美国评级与剩余期限是独立指数，OAS 为期权调整利差，不能与中国同期限企业债利差直接相减。标明观测日和过期或缓存风险。",
    }


def probe():
    """One-off availability test. Never publish a snapshot or advance a ledger."""
    panel = refresh(
        None,
        datetime.now(UTC).date(),
        Path(__file__).resolve().parents[1] / "data" / "rates",
    )
    if not panel["ice"]:
        print("ICE 未启用，跳过美国公司债。")
    print(
        "代码 | 单位 | 来源 | 状态 | 首日 | 末日 | 条数 | 同组空缺 | 同日核对 | 差异 | 提示"
    )
    for k, r in panel["reports"].items():
        print(
            k,
            r["unit"],
            r["source"],
            r["state"],
            r["first"],
            r["last"],
            r["count"],
            r["gaps"],
            r["checked"],
            r["conflicts"],
            r["error"] or r["fallback"],
            sep=" | ",
        )


if __name__ == "__main__":
    probe()
