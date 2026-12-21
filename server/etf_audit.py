"""Read-only cross-check against a pinned, independently published price archive."""

import csv
import io
import json
from concurrent.futures import ThreadPoolExecutor
from itertools import pairwise

from . import etf
from . import etf_data as data

ARCHIVE = (
    data.ROOT
    + "YuxuanXiu/China-ETF-LOF-Daily-Market-Data/1befd61ca0df43f95a7d7f9b8f873db92fb0e3ee/data_up_to_2025-11-17/"
)


def compare(rows, raw):
    other = {}
    for record in csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))):
        d = data.day(record[""])
        if d in other:
            raise ValueError("duplicate session")
        other[d] = data.number(record["CLOSE"], 0.0001)
    reference = {(a, b): other[b] / other[a] - 1 for a, b in pairwise(sorted(other))}
    issues = []
    matches = 0
    for prev, b in pairwise(rows):
        key = prev["d"], b["d"]
        if key not in reference:
            continue
        matches += 1
        adjusted = b["c"] * b["adj"] / (prev["c"] * prev["adj"]) - 1
        difference = (adjusted - reference[key]) * 1e4
        if abs(difference) > 1:
            issues.append([b["d"], round(difference, 4)])
    return matches, issues


def run():
    obj = etf.read()

    def audit(c):
        q = obj["quotes"][c]
        detail = etf.detail(c, q["version"])
        bars = detail["bars"]
        start = obj["catalog"][c]["listed"]
        url = f"{ARCHIVE}{c}_{start}_to_2025-11-17.csv"
        try:
            n, issues = compare(bars, data.fetch(url))
        except etf.FEED_ERRORS:
            n, issues = 0, []
        return {
            "code": c,
            "version": q["version"],
            "bars": len(bars),
            "last": q["last"],
            "gaps": detail["gaps"],
            "flagged": q["flags"],
            "matches": n,
            "diffBp": issues,
            "unverified": not n,
        }

    with ThreadPoolExecutor(4) as pool:
        rows = list(pool.map(audit, sorted(obj["quotes"])))
    return {
        "instruments": len(rows),
        "bars": sum(r["bars"] for r in rows),
        "matches": sum(r["matches"] for r in rows),
        "disputed": sum(len(r["diffBp"]) for r in rows),
        "unverified": sum(r["unverified"] for r in rows),
        "rows": rows,
    }


if __name__ == "__main__":
    report = run()
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if (
        not report["matches"]
        or report["disputed"]
        or report["unverified"]
        or any(r["gaps"] for r in report["rows"])
    ):
        raise SystemExit(1)
