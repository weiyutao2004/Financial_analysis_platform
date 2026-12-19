"""ChinaBond enterprise and benchmark yields from a public mirror, in percent."""

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date

from .research import day, fetch_source, number

TENORS = [1, 3, 5, 7, 10]
ROOT = "https://raw.githubusercontent.com/jy-zhang-sig/bond-yield-curve/HEAD/"
CURVES = {
    "AAA": ("corp_aaa", "2c9081e50a2f9606010a309f4af50111"),
    "AA": ("corp_aa", "2c90818812b319130112c279222836c3"),
    "A": ("corp_a", "2c9081e91e6a3313011e6d438a58000d"),
    "国债": ("gov", "2c9081e50a2f9606010a3068cae70001"),
    "国开债": ("cdb", "8a8b2ca037a7ca910137bfaa94fa5057"),
}
SOURCES = {
    key: (
        ("企业债 " + key if key.startswith("A") else key) + " · 到期收益率",
        f"{ROOT}data_{code}_ytm.json",
    )
    for key, (code, _) in CURVES.items()
}


def parse(raw, key, today):
    obj = json.loads(raw)
    meta = obj["meta"]
    code, curve = CURVES[key]
    if (meta["dataset"], meta["ycDefId"], meta["rateType"]) != (
        code + "_ytm",
        curve,
        "ytm",
    ):
        raise ValueError("曲线代码或收益率口径不符")
    terms = obj["terms"]
    if len(set(terms)) != len(terms):
        raise ValueError("期限重复")
    indices = [terms.index(f"{n}Y") for n in TENORS]
    rows = {}
    for d, values in zip(obj["dates"], obj["rows"], strict=True):
        day(d, today)
        if d < "2020-01-01":
            continue
        if d in rows or len(values) != len(terms):
            raise ValueError("日期重复或列数不符")
        if any(type(values[i]) not in (float, int) for i in indices):
            raise ValueError("期限数据缺失或格式异常")
        rows[d] = [number(values[i], -5, 40) for i in indices]
    if len(rows) < 250:
        raise ValueError("信用债历史不足 250 期")
    return rows


def refresh(previous, today):
    old = previous or {}
    result = {"tenors": TENORS, "series": {}, "reports": {}}

    def fetch(key):
        return fetch_source(key, SOURCES)

    with ThreadPoolExecutor(5) as pool:
        for key, (raw, digest, error) in zip(
            CURVES, pool.map(fetch, CURVES), strict=True
        ):
            prior = (
                old.get("series", {}).get(key, {})
                if old.get("tenors") == TENORS
                else {}
            )
            try:
                if error:
                    raise ValueError(error)
                rows = parse(raw, key, today)
                if prior and (
                    max(rows) < max(prior)
                    or len(rows.keys() & prior.keys()) < 0.98 * len(prior)
                ):
                    raise ValueError("日期倒退或历史缩短")
            except (
                ValueError,
                TypeError,
                AttributeError,
                IndexError,
                KeyError,
                OverflowError,
            ) as exc:
                rows = prior
                error = error or "解析异常 · " + str(exc)[:75]
                digest = (
                    old.get("reports", {}).get(key, {}).get("sha256") if prior else None
                )
            last = max(rows, default=None)
            if error:
                state = "缓存" if rows else "不可用"
            else:
                state = (
                    "已过期"
                    if (today - date.fromisoformat(last)).days > 6
                    else "格式通过"
                )
            result["series"][key] = rows
            result["reports"][key] = {
                "name": SOURCES[key][0],
                "url": SOURCES[key][1],
                "state": state,
                "first": min(rows, default=None),
                "last": last,
                "count": len(rows),
                "sha256": digest,
                "error": error,
            }
    return result


def benchmarks(market):
    """Check date-aligned mirror data without implying independent confirmation."""
    from statistics import mean

    credit = market["credit"]
    for name, key in (("国债", "cn"), ("国开债", "cdb")):
        values = credit["series"][name]
        ref = market["series"][key]
        dates = values.keys() & ref.keys()
        if not dates:
            continue
        diffs = [
            abs(values[d][i] - ref[d][market["tenors"].index(t)]) * 100
            for d in dates
            for i, t in enumerate(credit["tenors"])
        ]
        yield {
            "name": name + " · 信用债基准与利率页副本",
            "n": len(diffs),
            "max": round(max(diffs), 5),
            "mean": round(mean(diffs), 5),
            "limit": 0.01,
            "ok": max(diffs) <= 0.010001,
        }
