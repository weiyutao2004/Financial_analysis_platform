"""Bounded annual Treasury real curve reads, shared across all TIPS tenors."""

import hashlib
import json
import os
from urllib.parse import parse_qs, urlsplit
from xml.etree.ElementTree import ParseError

from defusedxml import ElementTree

from .research import day, number

URL = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_real_yield_curve&field_tdr_date_value={year}"
TERMS = (5, 7, 10, 20, 30)
KEYS = tuple(f"TIPS{n}" for n in TERMS)
ERRORS = (
    ParseError,
    ValueError,
    TypeError,
    KeyError,
    AttributeError,
    IndexError,
    OverflowError,
    RecursionError,
    OSError,
)


def digest(obj):
    return hashlib.sha256(
        json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def page(raw, today, year):
    doc = ElementTree.fromstring(raw)
    rows = {k: {} for k in KEYS}
    seen = set()
    for row in doc.findall(".//{*}properties"):
        cols = {c.tag.split("}")[-1]: c.text for c in row}
        d = cols["NEW_DATE"][:10]
        if day(d, today).year != year or d in seen:
            raise ValueError("财政部日期重复或年份不符")
        seen.add(d)
        for n, k in zip(TERMS, KEYS, strict=True):
            value = cols.get(f"TC_{n}YEAR")
            if value is None:
                continue
            try:
                rows[k][d] = round(number(value, -10, 100), 6)
            except (ValueError, TypeError):
                continue
    if not seen:
        raise ValueError("财政部年度没有记录")
    more = next(
        (e.get("href") for e in doc.findall(".//{*}link") if e.get("rel") == "next"),
        None,
    )
    return rows, seen, more


def download(load, year, today):
    url = URL.format(year=year)
    rows = {k: {} for k in KEYS}
    visited = set()
    days = set()
    pages = []
    for i in range(12):
        if url in visited:
            raise ValueError("分页循环")
        visited.add(url)
        raw, _, error = load(url)
        if error:
            raise ValueError(error)
        data, dates, more = page(raw, today, year)
        if days & dates:
            raise ValueError("财政部跨页日期重复")
        days.update(dates)
        for k in KEYS:
            rows[k].update(data[k])
        pages.append({"url": url, "sha256": hashlib.sha256(raw).hexdigest()})
        if not more:
            break
        # Never follow arbitrary upstream links. Copy only the validated page number.
        page_id = parse_qs(urlsplit(more).query).get("page", [str(i + 1)])[0]
        if not page_id.isdigit() or len(page_id) > 3:
            raise ValueError("分页号无效")
        url = URL.format(year=year) + "&page=" + page_id
    else:
        raise ValueError("财政部分页过多")
    return {"rows": rows, "pages": pages, "days": len(days)}


def complete(item, k, y):
    rows = item["rows"][k]
    return (
        len(rows) >= max(200, item["days"] * 0.95)
        and min(rows) <= f"{y}-01-15"
        and max(rows) >= f"{y}-12-16"
    )


def cached(path, y):
    try:
        if path.stat().st_size > 2_000_000:
            return None
        obj = json.loads(path.read_bytes())
        item = obj["item"]
        if obj["sha256"] != digest(item) or item["pages"][0]["url"] != URL.format(
            year=y
        ):
            return None
        if all(complete(item, k, y) for k in KEYS):
            return item
    except ERRORS:
        return None


def gather(load, folder, today, policy, review):
    batch = {k: {} for k in KEYS}
    sources = {k: {} for k in KEYS}
    failures = {k: [] for k in KEYS}
    for year in range(today.year, policy.startYear - 1, -1):
        path = folder / "treasury" / f"{year}.json"
        existing = cached(path, year) if year < today.year else None
        item = existing
        error = ""
        if not existing or (review and year >= today.year - policy.reviewYears):
            try:
                candidate = download(load, year, today)
                if existing and not all(complete(candidate, k, year) for k in KEYS):
                    raise ValueError("历史覆盖不足")
                item = candidate
                if year < today.year and all(complete(item, k, year) for k in KEYS):
                    path.parent.mkdir(parents=True, exist_ok=True)
                    tmp = path.with_suffix(f".{os.getpid()}.tmp")
                    tmp.write_text(json.dumps({"item": item, "sha256": digest(item)}))
                    tmp.replace(path)
            except ERRORS as exc:
                error = str(exc)[:80]
        for k in KEYS:
            if item and item["rows"][k]:
                values = item["rows"][k]
                batch[k].update(values)
                sources[k][str(year)] = {
                    "pages": item["pages"],
                    "count": len(values),
                    "first": min(values),
                    "last": max(values),
                }
                if not error and (
                    complete(item, k, year)
                    if year < today.year
                    else len(values) >= item["days"] * 0.95
                ):
                    continue
            failures[k].append(f"{year} · {error or '历史覆盖不足'}")
    return {k: (batch[k], sources[k], failures[k]) for k in KEYS}
