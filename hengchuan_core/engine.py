"""One research workflow for the official SDK and hosted Python strategies."""

import hashlib
import json
import math
from datetime import date, timedelta
from typing import Annotated, Literal

from pydantic import Field, StringConstraints, model_validator

from . import factors as ft
from .contracts import Input, Selection
from .ledger import Ledger, Strategy, perf


class Plan(Selection):
    project: str | None = Field(None, pattern=r"^[a-zA-Z0-9_-]{10,64}$")
    archive: Literal[False] = False
    parameters: dict = Field(default_factory=dict)
    packet: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")
    name: str = Field(min_length=1, max_length=60)
    source: Annotated[
        str, StringConstraints(strip_whitespace=False, min_length=1, max_length=32768)
    ]
    symbol: str
    benchmark: str
    trainFrom: date
    start: date
    testFrom: date
    end: date
    capital: float = Field(100000, ge=1000, le=1e10)
    commission: float = Field(1, ge=0, le=100)
    minimum: float = Field(0, ge=0, le=100)
    slippage: float = Field(2, ge=0, le=200)
    spreadCost: float = Field(1, ge=0, le=200)
    participation: float = Field(1, gt=0, le=100)
    lot: int = Field(100, ge=1, le=10000)

    @model_validator(mode="after")
    def check(self):
        if not self.trainFrom < self.start < self.testFrom < self.end:
            raise ValueError("训练、验证、测试日期必须依次递增")
        if self.symbol == self.benchmark or {self.symbol, self.benchmark} != set(
            self.versions
        ):
            raise ValueError("需选择两只不同的 ETF")
        if "\x00" in self.source:
            raise ValueError("无效代码")
        return self


class Spec(Input):
    features: list[tuple[str, int, int]] = Field(min_length=1, max_length=20)
    every: int = Field(ge=1, le=250)
    horizon: Literal[1, 5, 10, 20]
    target: Literal["return", "excess", "drawdown", "up", "outperform"]
    train: bool


def check_json(obj, depth=0):
    if depth > 12:
        raise ValueError("策略输出嵌套过深")
    if isinstance(obj, str):
        obj.encode("utf8")
        if "\x00" in obj:
            raise ValueError("无效文本")
    elif isinstance(obj, float) and not math.isfinite(obj):
        raise ValueError("数值无效")
    elif isinstance(obj, int) and abs(obj) > 1e100:
        raise ValueError("整数超限")
    elif isinstance(obj, (dict, list)):
        for v in obj:
            check_json(v, depth + 1)
        if isinstance(obj, dict):
            for v in obj.values():
                check_json(v, depth + 1)


def digest(obj):
    return hashlib.sha256(
        json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    ).hexdigest()


def configuration(plan, spec):
    return ft.SampleSet(
        **plan.model_dump(include={"symbol", "benchmark", "snapshot", "versions"}),
        train={"start": plan.trainFrom, "end": plan.start - timedelta(days=1)},
        validation={"start": plan.start, "end": plan.testFrom - timedelta(days=1)},
        test={"start": plan.testFrom, "end": plan.end},
        horizon=spec.horizon,
        target=spec.target,
        factors=[ft.Feature(key=k, window=n, lag=l) for k, n, l in spec.features],
    )


def target(value, universe):
    if value is None:
        return None
    if (
        not isinstance(value, dict)
        or not value.keys() <= set(universe)
        or any(type(n) not in (int, float) or not 0 <= n <= 1 for n in value.values())
        or sum(value.values()) > 1.000000001
    ):
        raise ValueError("策略须返回本组合的目标权重，合计不可超过 100%")
    return value


def decision(vm, p, cfg, i, model, portfolio, params=None, x=None):
    # Send only this date's permitted history. No future rows are mounted.
    days = p.days[max(0, i - 59) : i + 1]

    def safe(b):
        return (
            {
                k: b[k]
                for k in (
                    "d",
                    "o",
                    "h",
                    "l",
                    "c",
                    "v",
                    "a",
                    "total",
                    "dividend",
                    "units",
                )
            }
            if b and not b["flags"]
            else None
        )

    response = vm.ask(
        op="close",
        day=p.days[i],
        symbol=cfg.symbol,
        benchmark=cfg.benchmark,
        model=model,
        x=ft.features(p, cfg, i) if x is None else x,
        portfolio=portfolio,
        **({"params": params} if params is not None else {}),
        bars={c: [safe(p.raw(c, d)) for d in days] for c in cfg.versions},
        curves=[p.curves.get(d, {}) for d in p.days[max(0, i - 60) : i]],
    )
    if set(response) != {"weights"}:
        raise ValueError("无效目标")
    return target(response["weights"], cfg.versions)


def segment(
    plan, p, factory, check=lambda: None, locked=None, *, in_sample=False, trace=None
):
    test = locked is not None
    with factory(check) as vm:
        spec = Spec.model_validate(vm.ask(source=plan.source))
        cfg = configuration(plan, spec)
        if test:
            if spec.model_dump(mode="json") != locked["spec"]:
                raise ValueError("策略参数发生变化")
            model = locked["model"]
            train_info = locked["training"]
        else:
            rows = (
                [r for r in ft.samples(p, cfg, "train")[0] if r["y"] is not None]
                if spec.train
                else []
            )
            if spec.train and len(rows) < 20:
                raise ValueError("训练段有效样本不足 20 个")
            model = (
                vm.ask(
                    op="train",
                    params=plan.parameters,
                    symbol=cfg.symbol,
                    benchmark=cfg.benchmark,
                    x=[v["x"] for v in rows],
                    y=[v["y"] for v in rows],
                )["model"]
                if spec.train
                else None
            )
            train_info = {
                "count": len(rows),
                "mature": rows[-1]["mature"] if rows else None,
                "hash": digest(rows),
            }
        args = plan.model_dump(include=set(Strategy.model_fields))
        terms = Strategy(**args, weights={cfg.symbol: 100})
        book = Ledger(terms, cfg.versions)
        bench = Ledger(terms, cfg.versions)
        span = cfg.train if in_sample else cfg.test if test else cfg.validation
        prior = {}
        series = []
        signals = []
        for i, d in enumerate(p.days):
            if not str(span.start) <= d <= str(span.end):
                continue
            if len(series) % 10 == 0:
                check()
            today = {c: p.raw(c, d) for c in cfg.versions}
            if any(not r or (prior and r["flags"]) for r in today.values()):
                raise ValueError(f"{d} 缺少行情或事件待核，请调整区间")
            book.open(d, today, prior)
            bench.open(d, today, prior)
            if not prior:
                bench.pending = (d, {cfg.benchmark: 1.0})
            # During the in-sample replay the first rolling factors may still
            # be warming up. Do not pass incomplete training vectors to a fit.
            x = ft.features(p, cfg, i)
            warming = in_sample and spec.train and None in x
            if trace is not None:
                trace.append(
                    {
                        "d": d,
                        "x": x,
                        "due": sum(v for _, v in book.due),
                        "income": book.income,
                        "fees": book.fees,
                        "impact": book.impact,
                        "limited": book.limited,
                        "traded": book.traded,
                        "decision": len(series) % spec.every == 0 and not warming,
                    }
                )
            if len(series) % spec.every == 0 and not warming:
                w = decision(
                    vm,
                    p,
                    cfg,
                    i,
                    model,
                    {"cash": book.cash, "nav": book.nav, "positions": book.positions},
                    params=plan.parameters,
                    x=x,
                )
                if w is not None:
                    book.pending = (d, w)
                signals.append({"d": d, "target": w})
            prior = today
            series.append(
                {
                    "d": d,
                    "nav": book.nav,
                    "benchmark": bench.nav,
                    "cash": book.cash,
                    "dd": book.dd,
                    "positions": book.positions.copy(),
                }
            )
        if len(series) < 2:
            raise ValueError("所选区间共同交易日不足")

        def stats(k):
            return perf([r[k] for r in series], plan.capital, [r["d"] for r in series])

        return {
            "stats": stats("nav"),
            "benchmark": stats("benchmark"),
            "series": series,
            "orders": book.orders,
            "signals": signals,
            "fees": book.fees,
            "impact": book.impact,
            "income": book.income,
            "training": train_info,
            "logs": vm.logs,
            "model": model,
            "spec": spec.model_dump(mode="json"),
        }


def local_config(plan, spec):
    return ft.Dataset(
        symbol=plan.symbol,
        benchmark=plan.benchmark,
        versions=plan.versions,
        snapshot=plan.snapshot,
        factors=[ft.Feature(key=k, window=n, lag=l) for k, n, l in spec.features],
    )


def research(plan, p, factory, check=lambda: None, *, runtime="wasi", fitted=None):
    """Fit once. Preserve independent segment ledgers and separate guest lifetimes."""
    from . import ENGINE_VERSION, REPORT_VERSION, SDK_VERSION, STRATEGY_API
    from .snapshot import freeze

    if not p.days or str(plan.trainFrom) < p.days[0] or str(plan.end) > p.days[-1]:
        raise ValueError("所选日期超过两只 ETF 的共同覆盖范围")
    if len(p.days) > 6000:
        raise ValueError("数据范围过长")
    check_json(plan.parameters)
    packet = freeze(plan.versions, plan.snapshot, p)
    if plan.packet and plan.packet != packet["id"]:
        raise ValueError("数据快照摘要不匹配")
    trace = {}
    result = {"trace": trace}
    for name in ("validation", "test", "train"):
        check()
        history = []
        try:
            result[name] = (
                fitted
                if name == "validation" and fitted is not None
                else segment(
                    plan,
                    p,
                    factory,
                    check,
                    fitted,
                    in_sample=name == "train",
                    trace=history,
                )
            )
        except (ValueError, ArithmeticError) as exc:
            if name != "train":
                raise
            result["trainWarning"] = str(exc)[:200]
            continue
        trace[name] = history
        fitted = result["validation"]
    settings = plan.model_dump(
        mode="json", exclude={"source", "project", "name", "packet"}
    )
    result["provenance"] = {
        "engine": ENGINE_VERSION,
        "sdk": SDK_VERSION,
        "report": REPORT_VERSION,
        "api": STRATEGY_API,
        "name": plan.name,
        "runtime": runtime,
        "interpreter": "CPython WASI 3.14.11" if runtime == "wasi" else runtime,
        "seed": 42,
        "hashSeed": 7,
        "code": hashlib.sha256(plan.source.encode()).hexdigest(),
        "parameters": digest(plan.parameters),
        "model": digest(fitted["model"]),
        "snapshot": packet["id"],
        "calendar": digest(p.days),
        "plan": settings,
        "spec": fitted["spec"],
        "training": fitted["training"],
    }
    return result
