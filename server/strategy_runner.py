"""Host-side contract for sequential WASI strategies. Only JSON crosses the boundary."""

import hashlib
import importlib.util
import json
import math
import os
import selectors
import subprocess
import sys
from datetime import date, timedelta
from time import monotonic
from typing import Annotated, Literal

from pydantic import Field, StringConstraints, model_validator

from . import etf_features as ft
from .analytics import Input
from .etf_backtest import Ledger, Strategy, perf
from .etf_research import Selection
from .install_runtime import RUNTIME, command


class Plan(Selection):
    project: str | None = Field(None, pattern=r"^[a-zA-Z0-9_-]{10,64}$")
    archive: Literal[False] = False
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


def available():
    return (
        sys.platform == "linux"
        and not os.environ.get("BOND_DISABLE_WASI")
        and (RUNTIME / "python.wasm").is_file()
        and importlib.util.find_spec("wasmtime") is not None
    )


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


class Sandbox:
    def __init__(self, check=lambda: None):
        self.check = check
        self.logs = []
        self.deadline = monotonic() + 75
        self.total = 0

    def __enter__(self):
        if not available():
            raise ValueError("隔离运行环境未安装或已停用")
        self.check()
        self.proc = subprocess.Popen(
            **command(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
            start_new_session=True,
        )
        for stream in (self.proc.stdin, self.proc.stdout):
            os.set_blocking(stream.fileno(), False)
        return self

    def __exit__(self, *_):
        self.proc.kill()
        self.proc.wait()
        self.proc.stdin.close()
        self.proc.stdout.close()

    def ask(self, **request):
        data = memoryview(
            (
                json.dumps(
                    request, ensure_ascii=False, allow_nan=False, separators=(",", ":")
                )
                + "\n"
            ).encode()
        )
        result = bytearray()
        with selectors.DefaultSelector() as sel:
            sel.register(self.proc.stdout, selectors.EVENT_READ)
            sel.register(self.proc.stdin, selectors.EVENT_WRITE)
            while True:
                if monotonic() > self.deadline:
                    raise ValueError("运行超时")
                events = sel.select(0.4)
                if not events:
                    self.check()
                for key, _ in events:
                    if key.fileobj == self.proc.stdin:
                        n = self.proc.stdin.write(data)
                        data = data[n or 0 :]
                        if not data:
                            sel.unregister(self.proc.stdin)
                    else:
                        chunk = self.proc.stdout.read(8192)
                        if not chunk:
                            raise ValueError(
                                "沙箱已终止，请检查资源消耗、代码及运行环境"
                            )
                        result.extend(chunk)
                        self.total += len(chunk)
                        if len(result) > 65536 or self.total > 1024 * 1024:
                            raise ValueError("策略输出超限")
                if result.endswith(b"\n"):
                    if data:
                        raise ValueError("策略输出顺序错误")
                    break
        try:
            response = json.loads(result)
            check_json(response)
        except (RecursionError, ValueError) as exc:
            raise ValueError("策略输出格式错误") from exc
        if type(response) != dict:
            raise ValueError("无效策略结果")
        logs = response.pop("logs", [])
        if not isinstance(logs, list) or any(not isinstance(v, str) for v in logs):
            raise ValueError("无效日志")
        self.logs.extend([v[:250] for v in logs[:8]][: max(0, 100 - len(self.logs))])
        if "error" in response:
            raise ValueError(str(response["error"])[:320])
        return response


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


def decision(vm, p, cfg, i, model, portfolio, params=None):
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
        x=ft.features(p, cfg, i),
        portfolio=portfolio,
        **({"params": params} if params is not None else {}),
        bars={c: [safe(p.raw(c, d)) for d in days] for c in cfg.versions},
        curves=[p.curves.get(d, {}) for d in p.days[max(0, i - 60) : i]],
    )
    if set(response) != {"weights"}:
        raise ValueError("无效目标")
    return target(response["weights"], cfg.versions)


def run(plan, calendar, check=lambda: None, locked=None, *, in_sample=False):
    p = ft.panel(plan, calendar)
    test = locked is not None
    with Sandbox(check) as vm:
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
            warming = in_sample and spec.train and None in ft.features(p, cfg, i)
            if len(series) % spec.every == 0 and not warming:
                w = decision(
                    vm,
                    p,
                    cfg,
                    i,
                    model,
                    {"cash": book.cash, "nav": book.nav, "positions": book.positions},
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


def inspect_local(plan):
    # Only the isolated guest gets to import/execute uploaded Python.
    with Sandbox() as vm:
        spec = Spec.model_validate(vm.ask(source=plan.source))
    local_config(plan, spec)
    if plan.every != spec.every:
        raise ValueError("调仓频率与源码 EVERY 不一致")
    return spec.model_dump(mode="json")


def live(plan, locked, p, account, check):
    with Sandbox(check) as vm:
        spec = Spec.model_validate(vm.ask(source=plan.source))
        if spec.model_dump(mode="json") != locked["spec"]:
            raise ValueError("策略参数发生变化")
        cfg = (
            local_config(plan, spec)
            if "parameters" in locked
            else configuration(plan, spec)
        )
        weights = decision(
            vm,
            p,
            cfg,
            p.days.index(account["day"]),
            locked["model"],
            {k: account["ledger"][k] for k in ("cash", "nav", "positions")},
            params=locked.get("parameters"),
        )
        return weights, vm.logs
