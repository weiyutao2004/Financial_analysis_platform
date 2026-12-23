"""Point-in-time features and open-to-open labels. No fitted transforms here."""

import csv
import hashlib
import io
import json
import zlib

from sqlalchemy import Column, LargeBinary, String, Table, select

from hengchuan_core.factors import (
    CATALOG,
    CURVES,
    Dataset,
    Feature,
    Panel,
    SampleSet,
    clean,
    features,
    outcome,
    samples,
    value,
)

from . import etf, etf_audit, etf_data, store
from .etf_research import levels

__all__ = [
    "CATALOG",
    "CURVES",
    "Dataset",
    "Feature",
    "Panel",
    "SampleSet",
    "archive",
    "clean",
    "extend",
    "features",
    "outcome",
    "panel",
    "rates",
    "samples",
    "value",
]


archive = Table(
    "etf_research_archive",
    store.schema,
    Column("code", String, primary_key=True),
    Column("digest", String, nullable=False),
    Column("rows", LargeBinary, nullable=False),
    Column("created", String, nullable=False),
)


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


def panel(cfg, calendar=None):
    books, days, _ = etf.inputs(cfg)
    if calendar is not None:
        days = calendar
    if getattr(cfg, "archive", False):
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
