"""Run batch quality checks on the selected local market snapshot."""

import argparse
import hashlib
import itertools
import sqlite3
from datetime import date
from pathlib import Path
from statistics import mean

from . import store
from .market import TENORS, validate


def china_check(data, path):
    print("对照文件 SHA-256", hashlib.sha256(path.read_bytes()).hexdigest())
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        db.execute("PRAGMA trusted_schema=OFF")
        rows = db.execute("""
        SELECT observation_date, tenor, chinabond_yield, cfets_yield
        FROM yield_curve_comparisons WHERE observation_date=date
        ORDER BY observation_date, tenor
        """).fetchall()
    finally:
        db.close()
    pairs = {}
    for day, term, cb, cfets in rows:
        if day not in data or term not in [f"{t}Y" for t in TENORS]:
            continue
        rate = data[day][TENORS.index(int(term[:-1]))]
        if (day, term) in pairs:
            raise ValueError("对照样本重复")
        pairs[day, term] = ((rate - cb) * 100, (rate - cfets) * 100)
    if not pairs:
        raise ValueError("没有匹配的对照样本")
    print("同日同期限", min(pairs)[0], max(pairs)[0])
    for i, title in enumerate(("另一中债采集链路", "CFETS 曲线")):
        errors = [abs(pair[i]) for pair in pairs.values()]
        print(
            f"{title} n={len(errors)} 平均绝对偏差={mean(errors):.5f} bp 最大绝对偏差={max(errors):.4f} bp"
        )
        for key, pair in pairs.items():
            if abs(pair[i]) > 1:
                print("  超过 1 bp", *key, round(pair[i], 4))
    return max(abs(x[0]) for x in pairs.values()) <= 1


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--snapshot", type=int)
    parser.add_argument(
        "--reference", type=Path, help="本地只读数据库，包含 yield_curve_comparisons"
    )
    args = parser.parse_args()
    m = store.market(args.snapshot)
    if not m:
        raise SystemExit("需要先执行 python -m server.sync")
    ok = True
    print("快照", m["id"], m["asof"])
    for key, r in m["reports"].items():
        rows = m["series"][key]
        if not rows:
            print(key, r["state"], r.get("error", ""))
            if key not in ("treasury", "china"):
                ok = False
            continue
        validate(key, list(rows.items()), date.today())
        dates = sorted(map(date.fromisoformat, rows))
        gap = max(((b - a).days for a, b in itertools.pairwise(dates)), default=0)
        cells = sum(map(len, rows.values()))
        print(
            key,
            dates[0],
            dates[-1],
            len(rows),
            "期",
            cells,
            "个值，最大日历间隔",
            gap,
            "天",
            r["state"],
        )
        repeats = [
            b for a, b in zip(sorted(rows), sorted(rows)[1:]) if rows[a] == rows[b]
        ]
        if repeats:
            print("  相邻同值", ", ".join(repeats))
        if r["state"] != "已校验" or (date.today() - dates[-1]).days > (
            70 if key == "monthly" else 5
        ):
            ok = False
    print("月末汇率", len(m["history"]), "/ 25")
    if len(m["history"]) != 25 or len(m["checks"]) < 2:
        ok = False
    for c in m["checks"]:
        print(c["name"], c["n"], "组，最大偏差", c["max"], "bp，阈值", c["limit"], "bp")
        ok = ok and c["ok"]
    if args.reference:
        ok = china_check(m["series"]["cn"], args.reference) and ok
    if not ok:
        raise SystemExit("核心数据检查未全部通过")


if __name__ == "__main__":
    run()
