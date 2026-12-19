"""Presentation-only, calendar-day fund yields. Never write these to cash-flow rows."""

from datetime import date, timedelta
from itertools import pairwise
from math import prod

MAX_INTERPOLATION_DAYS = 7
FUND_KINDS = ("domestic", "income", "rate")


def seven_day_fraction(incomes, simple):
    """Return a fraction, not percentage points. Caller supplies seven calendar days."""
    gains = [income / 10000 for income in incomes]
    if simple:
        return sum(gains) * 365 / 7
    return prod(1 + x for x in gains) ** (365 / 7) - 1


def curve(code, product, alternatives=None):
    """Map ISO dates to (percentage points, provenance) for this snapshot only."""
    rows = product["rows"]
    if product["kind"] not in FUND_KINDS or not rows:
        return {}
    simple = product["currency"] == "CNY" and (
        code == "202301" or product.get("name") == "202301"
    )
    # Some snapshots select a newer short feed over a longer reported series.
    # Accept alternate rates only for the same share class and consistent income.
    alternate = {}
    if product["kind"] == "domestic" and alternatives:
        for vendor in ("cny", code):
            other = alternatives.get(vendor, {}).get(code, {})
            if other.get("currency") == product["currency"]:
                alternate.update(
                    (r["day"], r) for r in other["rows"] if r.get("rate") is not None
                )

    result = {}
    for i, row in enumerate(rows):
        day = row["day"]
        if row.get("rate") is not None:
            result[day] = (row["rate"], "reported")
            continue
        other = alternate.get(day)
        if (
            other
            and other.get("income") is not None
            and row.get("income") is not None
            and abs(other["income"] - row["income"]) <= 0.00011
        ):
            result[day] = (other["rate"], "alternate")
            continue
        if i < 6 or product["kind"] == "rate":
            continue
        # Rows are sorted and unique after import. Check continuity before
        # the FX calendar or the user's chart range can remove weekends.
        if (date.fromisoformat(day) - date.fromisoformat(rows[i - 6]["day"])).days != 6:
            continue
        incomes = [r.get("income") for r in rows[i - 6 : i + 1]]
        if None not in incomes:
            result[day] = (
                seven_day_fraction(incomes, simple) * 100,
                "simple" if simple else "compound",
            )

    # Freeze the endpoints. An interpolated day can never extend a later gap.
    for left, right in pairwise(sorted(result)):
        a = date.fromisoformat(left)
        span = (date.fromisoformat(right) - a).days
        if 1 < span <= MAX_INTERPOLATION_DAYS + 1:
            start, end = result[left][0], result[right][0]
            for i in range(1, span):
                value = start + (end - start) * i / span
                result[str(a + timedelta(days=i))] = (value, "interpolated")
    return result


def catalog(research, extended=None):
    products = research.get("funds", {}) | (extended or {})
    return {
        code: curve(code, product, research.get("alternateFunds"))
        for code, product in products.items()
        if product.get("kind") in FUND_KINDS
    }
