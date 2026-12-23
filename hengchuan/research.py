"""File-based IDE entry points. Local execution does not need network access."""

import csv
import json
from dataclasses import dataclass
from datetime import date
from html import escape
from pathlib import Path

from hengchuan_core import ENGINE_VERSION, SDK_VERSION
from hengchuan_core.engine import Plan, research
from hengchuan_core.snapshot import load, thaw

from .runtime import adapter

SEGMENTS = ("train", "validation", "test")


def dump(path, value):
    path.write_text(
        json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")),
        encoding="utf-8",
    )


@dataclass
class Result:
    plan: Plan
    packet: dict
    report: dict

    def upload_data(self, mode):
        from copy import deepcopy

        from hengchuan_core.engine import digest

        if mode not in ("A", "B"):
            raise ValueError("mode must be A or B")
        p = self.plan
        report = deepcopy(self.report)
        meta = report["provenance"]
        model = report["validation"]["model"]
        manifest = {
            "mode": mode,
            "project": p.name,
            "packet": p.packet,
            "symbol": p.symbol,
            "benchmark": p.benchmark,
            "versions": p.versions,
            "snapshot": p.snapshot,
            "start": str(p.trainFrom),
            "end": str(p.end),
            "capital": p.capital,
            "every": meta["spec"]["every"],
            "parameters": p.parameters,
            "code_sha256": meta["code"],
            "costs": p.model_dump(
                include={
                    "commission",
                    "minimum",
                    "slippage",
                    "spreadCost",
                    "lot",
                    "participation",
                }
            ),
        }
        if mode == "A":
            if meta["runtime"] != "wasi" or (
                meta["spec"]["train"] and not isinstance(model, dict)
            ):
                raise ValueError("A 模式需使用 WASI，训练结果须为 JSON 字典")
            manifest.update(source=p.source, model=model if model is not None else {})
        else:
            manifest["model"] = {"format": "json", "sha256": digest(model)}
            for name in SEGMENTS:
                if name in report:
                    for field in ("model", "logs"):
                        report[name].pop(field, None)
        return manifest, report

    def summary(self):
        return {
            name: self.report[name]["stats"] for name in SEGMENTS if name in self.report
        }

    def save(self, folder):
        """Private offline recovery directory. Never upload this folder as an Agent report."""
        root = Path(folder)
        root.mkdir(parents=True, exist_ok=True)
        dump(root / "snapshot.json", self.packet)
        dump(root / "report.json", self.report)
        dump(root / "manifest.json", self.report["provenance"])
        (root / "strategy.py").write_bytes(self.plan.source.encode())
        with (root / "daily.csv").open("w", encoding="utf-8-sig", newline="") as file:
            out = csv.writer(file)
            out.writerow(
                [
                    "segment",
                    "date",
                    "nav",
                    "cash",
                    "benchmark",
                    "fees",
                    "impact",
                    "due",
                    "income",
                ]
            )
            for name in self.summary():
                for r, t in zip(
                    self.report[name]["series"], self.report["trace"][name], strict=True
                ):
                    out.writerow(
                        [
                            name,
                            r["d"],
                            r["nav"],
                            r["cash"],
                            r["benchmark"],
                            t["fees"],
                            t["impact"],
                            t["due"],
                            t["income"],
                        ]
                    )
        self.plot(root / "report.html")
        return root

    def plot(self, path="report.html"):
        page = [
            '<!doctype html><meta charset="utf-8"><title>Hengchuan Research</title><style>body{font:16px system-ui;margin:4% auto;width:90%;max-width:960px;color:#142d45}svg{background:#f4f8fa;width:100%}small{color:#537387}</style>',
            "<h1>"
            + escape(self.plan.name)
            + "</h1><small>SDK "
            + SDK_VERSION
            + " · Engine "
            + ENGINE_VERSION
            + " · 绿色为策略，蓝色为基准。三段独立起算，训练段为样本内拟合。</small>",
        ]
        for name, stats in self.summary().items():
            rows = self.report[name]["series"]
            page.append(
                f"<h2>{name} · {rows[0]['d']} – {rows[-1]['d']}</h2><p>收益 {stats['gain']:.2%}　最大回撤 {stats['dd']:.2%}　终值 {rows[-1]['nav']:,.2f}</p>"
            )
            values = [r[k] for r in rows for k in ("nav", "benchmark")]
            lo, hi = min(values), max(values)
            page.append('<svg viewBox="0 0 900 194">')
            for key, color in (("benchmark", "#5683cb"), ("nav", "#009981")):
                pts = " ".join(
                    f"{10 + 880 * i / (len(rows) - 1):.2f},{184 - 174 * (r[key] - lo) / (hi - lo or 1):.2f}"
                    for i, r in enumerate(rows)
                )
                page.append(
                    f'<polyline stroke="{color}" stroke-width="2" fill="none" points="{pts}"/>'
                )
            page.append("</svg>")
        Path(path).write_text("\n".join(page), encoding="utf-8")
        return Path(path)


def execute(plan, packet, runtime):
    p = thaw(packet)
    report = research(plan, p, adapter(runtime), runtime=runtime)
    return Result(plan, packet, report)


def backtest(
    strategy,
    data,
    *,
    symbol,
    benchmark,
    train,
    validation,
    test,
    runtime="wasi",
    parameters=None,
    name=None,
    **costs,
):
    packet = data if isinstance(data, dict) else load(data)
    source = Path(strategy).read_bytes().decode("utf-8")
    inputs = packet["data"]
    for a, b in ((train, validation), (validation, test)):
        end, start = str(a[1]), str(b[0])
        if not str(a[0]) <= end < start or any(
            end < d < start for d in inputs["calendar"]
        ):
            raise ValueError("分段应连续，不能重叠或遗漏交易日")
        date.fromisoformat(end)
    if "spread_cost" in costs:
        costs["spreadCost"] = costs.pop("spread_cost")
    plan = Plan(
        name=name or Path(strategy).stem,
        source=source,
        packet=packet["id"],
        parameters=parameters or {},
        symbol=symbol,
        benchmark=benchmark,
        versions=inputs["versions"],
        snapshot=inputs["snapshot"],
        trainFrom=train[0],
        start=validation[0],
        testFrom=test[0],
        end=test[1],
        **costs,
    )
    return execute(plan, packet, runtime)


def reproduce(folder, *, allow_native=False):
    """Offline. Never auto-execute native code referenced by an untrusted report."""
    root = Path(folder)
    meta = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    if (meta["sdk"], meta["engine"]) != (SDK_VERSION, ENGINE_VERSION):
        raise ValueError(f"请安装原始 SDK {meta['sdk']} 和引擎 {meta['engine']}")
    if meta["runtime"] != "wasi" and not allow_native:
        raise ValueError("仅对本人可信代码显式使用 allow_native=True")
    original = open_result(root)
    return execute(original.plan, original.packet, meta["runtime"])


def open_result(folder):
    """Load a completed private run without executing its source."""
    root = Path(folder)
    meta = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    report = json.loads((root / "report.json").read_text(encoding="utf-8"))
    packet = load(root / "snapshot.json")
    source = (root / "strategy.py").read_bytes()
    import hashlib

    from hengchuan_core.engine import digest

    if (
        (meta["sdk"], meta["engine"]) != (SDK_VERSION, ENGINE_VERSION)
        or meta != report["provenance"]
        or meta["code"] != hashlib.sha256(source).hexdigest()
        or meta["snapshot"] != packet["id"]
        or meta["model"] != digest(report["validation"]["model"])
        or meta["parameters"] != digest(meta["plan"]["parameters"])
    ):
        raise ValueError("恢复目录、引擎版本或策略指纹不匹配")
    plan = Plan(
        **meta["plan"],
        source=source.decode("utf-8"),
        name=meta["name"],
        packet=packet["id"],
    )
    return Result(plan, packet, report)
