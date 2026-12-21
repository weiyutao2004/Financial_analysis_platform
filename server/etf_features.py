"""Point-in-time features and open-to-open labels. No fitted transforms here."""

import csv
import hashlib
import io
import itertools
import json
import math
import zlib
from dataclasses import dataclass
from datetime import date
from statistics import median, stdev
from typing import Literal

import numpy as np
from pydantic import Field, model_validator
from sqlalchemy import Column, LargeBinary, String, Table, select

from . import etf, etf_audit, etf_data, store
from .analytics import Input
from .etf_research import Selection, levels

archive = Table(
    "etf_research_archive",
    store.schema,
    Column("code", String, primary_key=True),
    Column("digest", String, nullable=False),
    Column("rows", LargeBinary, nullable=False),
    Column("created", String, nullable=False),
)

# id, label, group, unit, default observations, minimum delay, description
SPECS = [
    ("momentum", "含息动量", "价格", "%", 20, 0, "区间含息指数涨幅"),
    ("relative", "相对动量", "价格", "pp", 60, 0, "目标减基准的含息涨幅"),
    ("vol", "年化波动率", "风险", "%", 20, 0, "日收益样本标准差 × √250"),
    ("ma", "均线偏离", "价格", "%", 20, 0, "含息指数相对尾随均值"),
    (
        "rsi",
        "相对强弱",
        "价格",
        "0–100",
        14,
        0,
        "窗口内正收益之和除以绝对收益之和，平盘取 50",
    ),
    (
        "atr",
        "平均真实波幅",
        "风险",
        "%",
        14,
        0,
        "含息高低价与前收的最大区间，按前收归一化",
    ),
    ("turn", "成交额中位数", "流动性", "亿元", 20, 0, "每日成交额的中位数"),
    ("units", "份额变化", "流动性", "%", 5, 1, "剔除份额折算后的变动率"),
    ("premium", "折溢价", "流动性", "%", 1, 1, "同日收盘相对单位净值"),
    ("duration", "披露久期", "持仓", "年", 1, 1, "公告已发布的最近一份修正久期"),
    ("convexity", "披露凸性", "持仓", "年²", 1, 1, "按公告日取最近可用值"),
    ("ytm", "披露到期收益率", "持仓", "%", 1, 1, "按公告日取最近可用值"),
    ("beta", "估计久期", "风险", "年", 60, 1, "日收益对十年国债变动的尾随斜率取负"),
]
CURVES = {
    "G1": "1 年国债",
    "G3": "3 年国债",
    "G5": "5 年国债",
    "G10": "10 年国债",
    "G30": "30 年国债",
    "C1": "1 年国开",
    "C10": "10 年国开",
    "Slope": "10Y − 1Y",
    "curve": "曲率 2×5Y − 1Y − 10Y",
    "AAA-G": "AAA 利差",
    "AA-G": "AA 利差",
    "US10": "10 年美债",
    "FX": "美元兑离岸人民币",
}
for key, label in CURVES.items():
    category = (
        "跨市场" if key in ("US10", "FX") else "信用" if key.endswith("-G") else "利率"
    )
    SPECS.append(
        (key, label, category, "CNY" if key == "FX" else "%", 1, 1, "滞后可用观测值")
    )
    SPECS.append(
        (
            key + "_d",
            label + "变动",
            category,
            "%" if key == "FX" else "bp",
            5,
            1,
            "与窗口起点之差，汇率取涨跌幅",
        )
    )

CATALOG = {
    k: {
        "id": k,
        "name": name,
        "group": group,
        "unit": unit,
        "window": n,
        "delay": lag,
        "adjustable": n > 1,
        "description": description,
    }
    for k, name, group, unit, n, lag, description in SPECS
}


class Feature(Input):
    key: str = Field(max_length=24)
    window: int | None = Field(None, ge=1, le=250)
    lag: int | None = Field(None, ge=0, le=60)

    @model_validator(mode="after")
    def check(self):
        entry = CATALOG.get(self.key)
        if not entry:
            raise ValueError("未知因子")
        self.window = self.window or entry["window"]
        self.lag = entry["delay"] if self.lag is None else self.lag
        if (
            self.lag < entry["delay"]
            or (not entry["adjustable"] and self.window != 1)
            or (self.key in ("beta", "vol") and self.window < 2)
        ):
            raise ValueError("因子窗口或滞后期无效")
        return self

    @property
    def name(self):
        return f"{self.key}({self.window},-{self.lag})"


class Dataset(Selection):
    symbol: str = Field(pattern=r"^[15][0-9]{5}$")
    benchmark: str = Field(pattern=r"^[15][0-9]{5}$")
    factors: list[Feature] = Field(min_length=1, max_length=20)
    archive: bool = False

    @model_validator(mode="after")
    def check(self):
        if self.symbol == self.benchmark or set(self.versions) != {
            self.symbol,
            self.benchmark,
        }:
            raise ValueError("必须指定目标和不同的基准")
        if len({f.name for f in self.factors}) != len(self.factors):
            raise ValueError("因子重复")
        if self.start and self.end and self.start > self.end:
            raise ValueError("日期倒置")
        return self


class Span(Input):
    start: date
    end: date


class Experiment(Dataset):
    name: str = Field("ETF", min_length=1, max_length=60)
    train: Span
    validation: Span
    test: Span
    horizon: Literal[1, 5, 10, 20] = 5
    target: Literal["excess", "return", "outperform", "up", "drawdown"] = "excess"
    mode: Literal["fixed", "expanding", "rolling"] = "fixed"
    width: int = Field(120, ge=30, le=2500)
    embargo: int = Field(0, ge=0, le=60)
    models: list[
        Literal["linear", "ridge", "lasso", "elastic", "logistic", "forest", "lightgbm"]
    ] = Field(default_factory=lambda: ["ridge"], min_length=1, max_length=6)
    seed: int = Field(42, ge=0, le=2147483647)
    alpha: float = Field(1, ge=0.000001, le=1e5)
    depth: int = Field(3, ge=1, le=10)
    trees: int = Field(60, ge=5, le=250)
    grid: bool = False
    threshold: float = Field(0, ge=-1, le=1)
    allocation: float = Field(80, gt=0, le=100)
    frequency: int = Field(5, ge=1, le=250)
    capital: float = Field(100000, ge=1000, le=1e10)
    commission: float = Field(1, ge=0, le=100)
    minimum: float = Field(0, ge=0, le=100)
    slippage: float = Field(2, ge=0, le=200)
    spreadCost: float = Field(1, ge=0, le=200)
    lot: int = Field(100, ge=1, le=10000)
    participation: float = Field(1, gt=0, le=100)

    @property
    def classification(self):
        return self.target in ("up", "outperform")

    @model_validator(mode="after")
    def ordered(self):
        if (
            self.start
            or self.end
            or not (
                self.train.start
                <= self.train.end
                < self.validation.start
                <= self.validation.end
                < self.test.start
                <= self.test.end
            )
        ):
            raise ValueError("分区重叠或倒置")
        if len(set(self.models)) != len(self.models):
            raise ValueError("重复模型")
        for model in self.models:
            if (
                model not in ("forest", "lightgbm")
                and (model == "logistic") != self.classification
            ):
                raise ValueError("目标和模型不匹配")
        if self.classification and not 0 <= self.threshold <= 1:
            raise ValueError("概率阈值无效")
        return self


def parse_archive(raw):
    rows = {}
    for r in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        d = etf_data.day(r[""])
        if d in rows or d > "2025-11-17":
            raise ValueError("档案日期异常")
        o, h, l, c = [
            etf_data.number(r[k], 0.0001, 1e6) for k in ("OPEN", "HIGH", "LOW", "CLOSE")
        ]
        if not l <= min(o, c) <= max(o, c) <= h:
            raise ValueError("档案价格异常")
        v, a = etf_data.number(r["VOLUME"]), etf_data.number(r["AMT"])
        if not v or not a:
            continue
        rows[d] = {
            "d": d,
            "o": o,
            "h": h,
            "l": l,
            "c": c,
            "total": c,
            "v": v,
            "a": a,
            "proxy": True,
            "units": 1,
            "dividend": 0,
            "flags": [],
        }
    if len(rows) < 20:
        raise ValueError("档案过短")
    return rows


def extend(code, created):
    obj = etf.read()
    if code not in obj["quotes"]:
        raise ValueError("请先维护该 ETF 日线")
    old = obj["catalog"][code]["listed"]
    url = f"{etf_audit.ARCHIVE}{code}_{old}_to_2025-11-17.csv"
    raw = etf_data.fetch(url)
    rows = parse_archive(raw)
    q = obj["quotes"][code]
    current = etf_data.adjusted(code, etf.load(code, q["version"]))
    count, issues = etf_audit.compare(current, raw)
    if count < 5 or issues or min(rows) < old:
        raise ValueError("重叠记录不足，无法核对")
    digest = hashlib.sha256(raw).hexdigest()
    with store.engine.begin() as db:
        if not db.scalar(select(archive.c.code).where(archive.c.code == code)):
            db.execute(
                archive.insert().values(
                    code=code,
                    digest=digest,
                    created=created,
                    rows=zlib.compress(json.dumps(rows).encode()),
                )
            )
    return {
        "code": code,
        "count": len(rows),
        "first": min(rows),
        "matched": count,
        "issues": issues,
        "digest": digest,
    }


def rates(market):
    values = levels(market)
    for d, row in values.items():
        if all(k in row for k in ("G1", "G5", "G10")):
            row["curve"] = 2 * row["G5"] - row["G1"] - row["G10"]
    for series, k, term in [("fx", "FX", 0), ("us", "US10", 10)]:
        if term and term not in market.get("tenors", []):
            continue
        idx = market["tenors"].index(term) if term else 0
        for d, row in market.get("series", {}).get(series, {}).items():
            if len(row) > idx and row[idx] is not None:
                values.setdefault(d, {})[k] = row[idx]
    return values


@dataclass
class Panel:
    books: dict
    days: list
    curves: dict

    def raw(self, c, d):
        return self.books[c].get(d)


def panel(cfg, calendar=None):
    books, days, _ = etf.inputs(cfg)
    if calendar is not None:
        days = calendar
    if cfg.archive:
        with store.engine.connect() as db:
            for c, b in books.items():
                blob = db.scalar(select(archive.c.rows).where(archive.c.code == c))
                if not blob:
                    raise ValueError(c + " 未导入研究档案")
                first = min(b)
                b.update(
                    {
                        d: r
                        for d, r in json.loads(zlib.decompress(blob)).items()
                        if d < first
                    }
                )
                days = sorted(set(days) | b.keys())
    lo = max(min(b) for b in books.values())
    hi = min(max(b) for b in books.values())
    return Panel(
        books,
        [d for d in days if lo <= d <= hi],
        rates(store.market(cfg.snapshot)) if cfg.snapshot else {},
    )


def value(p, cfg, f, i):
    key = f.key
    j = i - f.lag
    n = f.window
    if j < 0:
        return None
    d = p.days[j]
    if key.removesuffix("_d") in CURVES:
        series = key.removesuffix("_d")
        last = p.curves.get(d, {}).get(series)
        if key == series or last is None:
            return last
        if j < n:
            return None
        start = p.curves.get(p.days[j - n], {}).get(series)
        if start is None:
            return None
        return (last / start - 1) * 100 if series == "FX" else (last - start) * 100
    book = p.books[cfg.symbol]
    if key in ("duration", "convexity", "ytm"):
        return max(
            (
                (b["published"], t, b[key])
                for t, b in book.items()
                if t <= d and key in b and b.get("published", "9999") <= d
            ),
            default=(None, None, None),
        )[2]
    start = j - n + (key in ("turn", "premium"))
    if start < 0:
        return None
    span = p.days[start : j + 1]
    rows = [book.get(day) for day in span]
    if not clean(rows):
        return None
    a, b = rows[0], rows[-1]
    if key == "turn":
        return median(z["a"] for z in rows) / 1e8
    if key == "premium":
        return (b["c"] / b["nav"] - 1) * 100 if b.get("nav") else None
    if key == "units":
        if not all(z.get("shares") for z in rows):
            return None
        return (
            b["shares"] / (a["shares"] * math.prod(z["units"] for z in rows[1:])) - 1
        ) * 100
    perf = b["total"] / a["total"] - 1
    if key == "relative":
        peer = [p.raw(cfg.benchmark, t) for t in span]
        if not clean(peer):
            return None
        perf -= peer[-1]["total"] / peer[0]["total"] - 1
    if key in ("relative", "momentum"):
        return perf * 100
    if key == "ma":
        return (b["total"] * n / sum(z["total"] for z in rows[1:]) - 1) * 100
    returns = [z["total"] / r["total"] - 1 for r, z in itertools.pairwise(rows)]
    if key == "vol":
        return stdev(returns) * math.sqrt(250) * 100
    if key == "rsi":
        denom = sum(map(abs, returns))
        return sum(max(v, 0) for v in returns) / denom * 100 if denom else 50.0
    if key == "atr":
        ranges = []
        for r, z in itertools.pairwise(rows):
            high = (z["h"] * z["units"] + z["dividend"]) / r["c"]
            low = (z["l"] * z["units"] + z["dividend"]) / r["c"]
            ranges.append(max(1, high) - min(1, low))
        return sum(ranges) / n * 100
    if key == "beta":
        g = [p.curves.get(t, {}).get("G10") for t in span]
        if None in g:
            return None
        x = np.diff(g)
        x -= x.mean()
        return float(-100 * (x @ returns) / (x @ x)) if x @ x > 1e-12 else None
    raise ValueError("未知特征")


def clean(rows):
    return all(
        z and not z["flags"] and z.get("proxy") == rows[0].get("proxy") for z in rows
    )


def features(p, cfg, i):
    return [value(p, cfg, f, i) for f in cfg.factors]


def outcome(rows):
    # Enter after opening entitlements on T+1, exit at the open on T+H+1.
    price = rows[0]["o"]
    quantity, receivable, peak, down = 1.0, 0.0, price, 0.0
    for i, b in enumerate(rows):
        if i:
            receivable += quantity * b["dividend"]
            quantity *= b["units"]
        wealth = quantity * (b["o"] if i == len(rows) - 1 else b["c"]) + receivable
        peak = max(peak, wealth)
        down = min(down, wealth / peak - 1)
    return wealth / price - 1, down


def samples(p, cfg, part, *, counts_only=False):
    span = getattr(cfg, part)
    indices = [i for i, d in enumerate(p.days) if str(span.start) <= d <= str(span.end)]
    counts = {
        "days": len(indices),
        "boundary": 0,
        "missing": 0,
        "events": 0,
        "valid": 0,
        "distinct": 0,
        "proxy": 0,
    }
    rows = []
    next_index = 0
    for i in indices:
        d = p.days[i]
        x = features(p, cfg, i)
        end = i + cfg.horizon + 1
        row = {"d": d, "x": x, "y": None, "exit": None}
        rows.append(row)
        if end + cfg.embargo > indices[-1]:
            counts["boundary"] += 1
            continue
        dates = p.days[i : end + 1]
        a, b = ([p.raw(c, k) for k in dates] for c in (cfg.symbol, cfg.benchmark))
        if None in x or None in a or None in b:
            counts["missing"] += 1
            continue
        if (
            not clean(a)
            or not clean(b)
            or (part != "train" and (a[0].get("proxy") or b[0].get("proxy")))
        ):
            counts["events"] += 1
            continue
        if not counts_only:
            r, dd = outcome(a[1:])
            ref = outcome(b[1:])[0]
            y = {
                "return": r,
                "excess": r - ref,
                "drawdown": dd,
                "outperform": int(r > ref),
                "up": int(r > 0),
            }[cfg.target]
            row.update(y=y, exit=p.days[end], mature=p.days[end + cfg.embargo])
        counts["valid"] += 1
        counts["proxy"] += int(bool(a[0].get("proxy") or b[0].get("proxy")))
        if i >= next_index:
            counts["distinct"] += 1
            next_index = i + cfg.horizon
    return rows, counts
