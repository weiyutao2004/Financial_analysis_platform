"""Mainland listed bond ETFs. All feeds are research copies, not exchange quotes."""

import csv
import io
import itertools
import json
import math
import re
import struct
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from statistics import stdev

import httpx

CN = timezone(timedelta(hours=8))
ROOT = "https://raw.githubusercontent.com/"
CATALOG = ROOT + "Perry139/etf-analysis/HEAD/data/all_market.json"
BOARD = ROOT + "iniestao/etf-board/data/"
SHARES = ROOT + "iniestao/etf-board/HEAD/data/shares/"
# >1 bp vs YuxuanXiu's adjusted-close series. Never guess which vendor is right.
DISPUTED = {
    ("511260", "2025-09-23"),
    ("511190", "2025-09-18"),
    ("159398", "2025-10-20"),
}
COLUMNS = ["open", "high", "low", "close", "volume", "amount", "adj_ratio"]
MANUAL = [
    "code",
    "date",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "amount",
    "cash",
    "pay",
    "split",
    "nav",
    "shares",
    "duration",
    "convexity",
    "ytm",
    "rating",
    "sector",
    "published",
    "index_tr",
]


def today():
    return datetime.now(CN).date().isoformat()


def day(value, future=False):
    d = date.fromisoformat(value)
    if str(d) != value or d.year < 1990 or (not future and value > today()):
        raise ValueError("日期不合法或包含未来行情")
    return value


def number(value, lower=0, upper=1e15):
    x = float(value)
    if not math.isfinite(x) or not lower <= x <= upper:
        raise ValueError("数值无效或超出范围")
    return x


def classify(index):
    for word, style in [
        ("可转", "转债及可交换债"),
        ("地方政府", "地方政府债"),
        ("国债及政策", "国债与政金债"),
        ("国开", "国开债"),
        ("政策性", "政策性金融债"),
        ("国债", "国债"),
    ]:
        if word in index:
            return ("可转债" if word == "可转" else "利率债"), style
    for word, style in [
        ("科技创新", "科创债"),
        ("城投", "城投债"),
        ("信用", "信用债"),
        ("利差因子", "利差因子"),
        ("公司债", "公司债"),
        ("短融", "短期融资券"),
    ]:
        if word in index:
            return "信用债", style
    return "待分类", "待核实"


def directory(obj=None):
    if obj is None:
        seed = json.loads(
            Path(__file__).with_name("etf_directory.json").read_text(encoding="utf8")
        )
        rows = seed["rows"]
        stamp = seed["dataDate"]
    else:
        rows = [
            r
            for group in obj["managers"].values()
            for r in group
            if r["cat1"] == "债券"
        ]
        stamp = day(obj["dataDate"])
    result = {}
    for r in rows:
        c = r["code"]
        if (
            not re.fullmatch("[15][0-9]{5}", c)
            or c in result
            or not r["indexName"]
            or any(
                not isinstance(r[k], str) or len(r[k]) > 100
                for k in ("name", "indexName", "mgr")
            )
        ):
            raise ValueError("代码或名称异常")
        group, style = classify(r["indexName"])
        result[c] = {
            "code": c,
            "name": r["name"],
            "group": group,
            "style": style,
            "index": r["indexName"],
            "listed": day(r["lstDt"]),
            "manager": r["mgr"],
            "size": number(r["scaleYi"]),
            "sizeDate": day(r["pubDt"]),
            "fee": number(r["mgtFee"], 0, 10),
            "trust": number(r["trstFee"], 0, 10),
        }
    if not 40 <= len(result) <= 500:
        raise ValueError("目录数量异常")
    return stamp, result


def fetch(url):
    with httpx.stream("GET", url, timeout=12) as response:
        response.raise_for_status()
        data = bytearray()
        for block in response.iter_bytes():
            data.extend(block)
            if len(data) > 12_000_000:
                raise ValueError("文件过大")
        return bytes(data)


def validate(bar):
    o, h, l, c = [number(bar[k], 0.001, 1e5) for k in "ohlc"]
    v, a = number(bar["v"]), number(bar["a"])
    number(bar["f"], 1e-6, 1e6)
    if (
        not l <= min(o, c) <= max(o, c) <= h
        or not v
        or not a
        or not l - 0.003 <= a / v <= h + 0.003
    ):
        raise ValueError("OHLC 或成交均价异常")
    d = day(bar["d"])
    if date.fromisoformat(d).weekday() > 4:
        raise ValueError("非交易日")


def decode(raw, code):
    size = struct.unpack_from("<I", raw, 4)[0]
    if raw[:4] != b"ETH1" or not 20 < size < 4096:
        raise ValueError("行情文件头异常")
    header = json.loads(raw[8 : 8 + size])
    n = header["n"]
    fields = header["cols"]
    pos = 8 + size
    if (
        header["code"] != code
        or fields[:7] != COLUMNS
        or not 2 <= n <= 5000
        or len(raw) != pos + 4 * n * (1 + len(fields))
    ):
        raise ValueError("代码、列或长度不符")
    dates = struct.unpack_from(f"<{n}i", raw, pos)
    fields = [struct.unpack_from(f"<{n}f", raw, pos + 4 * n * j) for j in range(1, 8)]
    if list(dates) != sorted(set(dates)) or (dates[0], dates[-1]) != (
        header["start"],
        header["end"],
    ):
        raise ValueError("日期重复或乱序")
    result = []
    for i, d in enumerate(dates):
        b = {
            k: round(field[i], p)
            for k, field, p in zip(
                "ohlcvaf", fields, [4, 4, 4, 4, 0, 2, 10], strict=True
            )
        }
        b["d"] = str(date.fromisoformat(str(d)))
        validate(b)
        result.append(b)
    return result


def parse_shares(raw, market):
    obj = json.loads(raw)
    if (
        obj["unit"] != "share"
        or obj["market"] != market
        or sorted(set(obj["d"])) != obj["d"]
    ):
        raise ValueError("份额单位或日期异常")
    return [day(x) for x in obj["d"]], obj["c"]


def merge(old, new, listed, shares=None):
    """Retain delisted history and manual fields. Refuse silent rewrites of old bars."""
    if new[0]["d"] < listed or (old and new[-1]["d"] < old[-1]["d"]):
        raise ValueError("上市日前数据或最新日期倒退")
    rows = {r["d"]: dict(r) for r in old}
    overlap = {r["d"] for r in new} & rows.keys()
    if old and (
        not overlap
        or any(
            d not in overlap and not b.get("manual")
            for d, b in rows.items()
            if d >= new[0]["d"]
        )
    ):
        raise ValueError("历史断档或缩短")
    # Vendor factors are rebased to the latest close. Anchor to an unchanged
    # overlap, retaining old bytes and accepting only a common scale change.
    scale = next(
        (
            rows[b["d"]]["f"] / b["f"]
            for b in new
            if b["d"] in rows and not rows[b["d"]].get("manual")
        ),
        1.0,
    )
    for incoming in new:
        r = dict(incoming, f=round(incoming["f"] * scale, 10))
        prior = rows.setdefault(r["d"], {})
        if prior.get("manual"):
            continue
        if prior and any(
            not math.isclose(prior[k], r[k], rel_tol=1e-6) for k in "ohlcvaf"
        ):
            raise ValueError("已存行情修订，需人工核对 " + r["d"])
        if not prior:
            prior.update(r)
    if shares and (series := shares[1].get(shares[2])) is not None:
        for d, v in zip(shares[0], series, strict=True):
            if d in rows and v and not rows[d].get("manualShares"):
                rows[d]["shares"] = number(v, 1)
    return [rows[d] for d in sorted(rows)]


def overrides(raw, code, old, listed):
    """CSV patch. A complete bar is authoritative, sparse rows amend events or disclosures."""
    reader = csv.DictReader(io.StringIO(raw.decode("utf-8-sig").strip()))
    if (
        not reader.fieldnames
        or set(reader.fieldnames) - set(MANUAL)
        or len(set(reader.fieldnames)) != len(reader.fieldnames)
    ):
        raise ValueError("请使用模板列名")
    rows = {r["d"]: dict(r) for r in old}
    seen = set()
    for record in reader:
        r = {k: v.strip() for k, v in record.items() if v and v.strip()}
        d = day(r["date"])
        if r["code"] != code or d < listed or d in seen:
            raise ValueError("代码不符、上市日前或重复日期")
        seen.add(d)
        b = rows.setdefault(d, {"d": d, "f": 1.0})
        if any(k in r for k in MANUAL[2:8]):
            b.update(
                {
                    k: number(r[key])
                    for k, key in zip("ohlcva", MANUAL[2:8], strict=True)
                }
            )
            b["manual"] = True
        validate(b)
        if "pay" in r and "cash" not in r:
            raise ValueError("补录到账日必须同时提供分红")
        if any(k in r for k in ("cash", "pay", "split")):
            b["cash"] = number(r.get("cash", 0), 0, 1e4)
            b["split"] = number(r.get("split", 1), 0.001, 1000)
            b["pay"] = day(r["pay"], True) if b["cash"] else d
            if b["pay"] < d:
                raise ValueError("到账日早于除息日")
        if "shares" in r:
            b.update(shares=number(r["shares"], 1), manualShares=True)
        if "index_tr" in r:
            b["index_tr"] = number(r["index_tr"], 0.0001, 1e9)
        if "nav" in r:
            b["nav"] = number(r["nav"], 0.001, 1e5)
        if any(k in r for k in MANUAL[13:18]):
            published = day(r["published"])
            if published < d:
                raise ValueError("公告日早于报告期")
            b["published"] = published
            for k, lo, hi in [
                ("duration", 0, 100),
                ("convexity", -10000, 10000),
                ("ytm", -10, 100),
            ]:
                if k in r:
                    b[k] = number(r[k], lo, hi)
            for k in ("rating", "sector"):
                if k in r:
                    b[k] = r[k][:160]
    if not seen or len(rows) > 10000:
        raise ValueError("空文件或历史超过上限")
    result = [rows[d] for d in sorted(rows)]
    for prev, b in itertools.pairwise(result):
        if b.get("cash", 0) >= prev["c"]:
            raise ValueError("分红超过前收")
    return result


def adjusted(code, raw, group="利率债"):
    """Price chart factor and exact ex-date total return are separate concepts."""
    out = []
    wealth = 100.0
    factor = 1.0
    for b in raw:
        d = b["d"]
        flags = []
        cash = b.get("cash", 0.0)
        split = b.get("split", 1.0)
        ret = None
        if out:
            p = out[-1]
            ratio = b["f"] / p["f"]
            if "cash" not in b:
                if (code, d) in DISPUTED:
                    flags.append("跨源复权分歧")
                if abs(ratio - 1) > 1e-6:
                    if 1 < ratio < 1.1 and not (p.get("manual") or b.get("manual")):
                        cash = round(p["c"] * (1 - 1 / ratio), 5)
                        flags.append("因子推算分红")
                    else:
                        # Preserve vendor chart continuity only. No trading on a guessed split.
                        split = ratio
                        flags.append("折算待核")
                gap = b["o"] * split / (p["c"] - cash) - 1
                if abs(gap) > 0.035 or (group == "信用债" and gap < -0.004):
                    flags.append("异常跳空")
            if cash >= p["c"]:
                raise ValueError("分红超过前收")
            factor *= split * p["c"] / (p["c"] - cash)
            wealth *= (b["c"] * split + cash) / p["c"]
            ret = (b["c"] * split + cash) / p["c"] - 1
            if not math.isfinite(wealth * factor):
                raise ValueError("复权异常")
        out.append(
            dict(
                b,
                dividend=cash,
                units=split,
                flags=flags,
                ret=ret,
                total=wealth,
                adj=factor,
            )
        )
    return out


def disclosures(bars, calendar):
    # Observed NAV and tracked total-return index, for display only.
    sessions = {
        d: i for i, d in enumerate(sorted(set(calendar) | {b["d"] for b in bars}))
    }
    active = []
    for p, b in itertools.pairwise(bars):
        if sessions[b["d"]] != sessions[p["d"]] + 1 or b["flags"]:
            active.clear()
            continue
        if p.get("shares") and b.get("shares") and b.get("nav"):
            b["flow"] = (b["shares"] - p["shares"] * b["units"]) * b["nav"]
        if not all(row.get("nav") and row.get("index_tr") for row in (b, p)):
            active.clear()
            continue
        nav_return = (b["nav"] * b["units"] + b["dividend"]) / p["nav"] - 1
        active.append(nav_return - (b["index_tr"] / p["index_tr"] - 1))
        if len(active) >= 60:
            b["tracking"] = stdev(active[-60:]) * 250**0.5
