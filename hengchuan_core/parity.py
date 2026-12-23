"""Ordered, date-aware comparison. No rounding of quantities or fold boundaries."""

from collections import Counter, defaultdict
from math import isclose

PARTS = ("train", "validation", "test")
MISSING = object()


def by_day(rows):
    groups = defaultdict(list)
    for row in rows:
        groups[row["d"]].append(row)
    return groups


def represent(v):
    if v is MISSING:
        return "<missing>"
    if isinstance(v, (dict, list)):
        return f"<{type(v).__name__}:{len(v)}>"
    if isinstance(v, str):
        return v[:256]
    return v


def compare(local, cloud, *, scope="full"):
    errors = []
    counts = Counter()
    dates = set()

    def visit(part, day, group, key, a, b):
        if isinstance(a, dict) and isinstance(b, dict):
            for field in sorted(a.keys() | b.keys()):
                visit(
                    part,
                    day,
                    group,
                    f"{key}.{field}" if key else field,
                    a.get(field, MISSING),
                    b.get(field, MISSING),
                )
            return
        if isinstance(a, list) and isinstance(b, list):
            for i in range(max(len(a), len(b))):
                visit(
                    part,
                    day,
                    group,
                    f"{key}[{i}]",
                    a[i] if i < len(a) else MISSING,
                    b[i] if i < len(b) else MISSING,
                )
            return
        if type(a) in (int, float) and type(b) in (int, float):
            exact = key.endswith((".qty", ".limited")) or ".positions." in key
            eps = (
                1e-8
                if key.rsplit(".", 1)[-1]
                in (
                    "cash",
                    "nav",
                    "fee",
                    "fees",
                    "due",
                    "impact",
                    "income",
                    "traded",
                    "benchmark",
                )
                else 1e-12
            )
            if a == b or (not exact and isclose(a, b, abs_tol=eps, rel_tol=0)):
                return
        elif type(a) is type(b) and a == b:
            return
        counts[group] += 1
        errors.append(
            {
                "segment": part,
                "day": day,
                "group": group,
                "field": key,
                "local": represent(a),
                "cloud": represent(b),
            }
        )

    def metadata(r):
        v = dict(r["provenance"])
        if scope == "ledger":
            for k in ("model", "code", "runtime", "hashSeed", "seed", "interpreter"):
                v.pop(k, None)
        return v

    visit("run", "", "inputs", "", metadata(local), metadata(cloud))
    for part in PARTS:
        a, b = local.get(part), cloud.get(part)
        if a is None or b is None:
            visit(part, "", "segment", part, a, b)
            continue
        for field, key in (
            ("trace", "factors"),
            ("signals", "signal"),
            ("orders", "trade"),
            ("series", "account"),
        ):

            def rows(report, part=part, field=field):
                return (
                    report["trace"][part] if field == "trace" else report[part][field]
                )

            left, right = by_day(rows(local)), by_day(rows(cloud))
            # Preserve execution sequence within an auction, even for the same security.
            for d in sorted(left.keys() | right.keys()):
                dates.add(d)
                if field == "trace" and len(left[d]) == len(right[d]) == 1:
                    x, y = left[d][0], right[d][0]
                    visit(part, d, "factors", "x", x.get("x"), y.get("x"))
                    visit(
                        part,
                        d,
                        "execution",
                        "ledger",
                        {k: v for k, v in x.items() if k != "x"},
                        {k: v for k, v in y.items() if k != "x"},
                    )
                else:
                    visit(part, d, key, field, left[d], right[d])
        for k in (
            "stats",
            "benchmark",
            "fees",
            "impact",
            "income",
            "training",
            "spec",
            "model",
        ):
            if scope == "ledger" and k == "model":
                continue
            visit(part, "", "summary", k, a.get(k, MISSING), b.get(k, MISSING))
    errors.sort(key=lambda row: row["day"] or "9999-99-99")
    return {
        "scope": scope,
        "match": not errors,
        "days": len(dates),
        "first": (errors[0]["day"] or None) if errors else None,
        "counts": dict(counts),
        "differences": errors,
    }


class Replay:
    """B-mode VM substitute. Replay recorded decisions only, never import user code."""

    logs = ()

    def __init__(self, report):
        self.spec = report["provenance"]["spec"]
        self.weights = {
            s["d"]: s["target"]
            for name in PARTS
            for s in report.get(name, {}).get("signals", [])
        }

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def ask(self, **payload):
        if "source" in payload:
            return self.spec
        if payload["op"] == "train":
            return {"model": None}
        return {"weights": self.weights.get(payload["day"])}
