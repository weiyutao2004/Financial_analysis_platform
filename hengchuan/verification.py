"""Portable comparison reports. Treat every field as untrusted display data."""

import csv
from html import escape
from pathlib import Path

from hengchuan_core.parity import compare

from .research import dump


def safe(v):
    return (
        "'" + v
        if isinstance(v, str) and v.lstrip().startswith(("=", "+", "-", "@"))
        else v
    )


class Comparison(dict):
    def summary(self):
        return {k: v for k, v in self.items() if k != "differences"}

    def save(self, path):
        root = Path(path)
        root.mkdir(parents=True, exist_ok=True)
        dump(root / "comparison.json", self)
        fields = ["segment", "day", "group", "field", "local", "cloud"]
        for name, groups in (
            ("daily", None),
            ("factor", {"factors"}),
            ("trade", {"trade", "execution"}),
        ):
            with (root / (name + "_diff.csv")).open(
                "w", encoding="utf-8-sig", newline=""
            ) as f:
                out = csv.writer(f)
                out.writerow(fields)
                for row in self["differences"]:
                    if groups is None or row["group"] in groups:
                        out.writerow([safe(row[k]) for k in fields])
        rows = [fields] + [[str(r[k]) for k in fields] for r in self["differences"]]
        table = "".join(
            "<tr>" + "".join("<td>" + escape(c) + "</td>" for c in row) + "</tr>"
            for row in rows
        )
        (root / "comparison.html").write_text(
            '<!doctype html><meta charset="utf-8"><title>Hengchuan · Comparison</title><style>body{font:15px system-ui;color:#152f49;margin:5%}td{padding:8px;border-bottom:1px solid #dde6ee}tr:first-child{background:#eef6f5}</style><h1>Hengchuan · Comparison</h1><p>'
            + escape(str(self.summary()))
            + "</p><table>"
            + table
            + "</table>",
            encoding="utf-8",
        )
        return root


def compare_reports(local, cloud):
    return Comparison(compare(local, cloud))
