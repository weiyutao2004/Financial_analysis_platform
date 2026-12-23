"""Host-side contract for sequential WASI strategies. Only JSON crosses the boundary."""

import importlib.util
import os
import sys

from hengchuan_core import wasi
from hengchuan_core.engine import (
    Plan,
    Spec,
    check_json,
    configuration,
    decision,
    digest,
    local_config,
    research,
    segment,
    target,
)

from . import etf_features as ft
from .install_runtime import RUNTIME

__all__ = [
    "Plan",
    "Sandbox",
    "Spec",
    "available",
    "check_json",
    "digest",
    "inspect_local",
    "live",
    "research",
    "run",
    "target",
]


def available():
    return (
        sys.platform == "linux"
        and not os.environ.get("BOND_DISABLE_WASI")
        and (RUNTIME / "python.wasm").is_file()
        and importlib.util.find_spec("wasmtime") is not None
    )


class Sandbox(wasi.Sandbox):
    def __init__(self, check=lambda: None):
        if not available():
            raise ValueError("隔离运行环境未安装或已停用")
        super().__init__(RUNTIME, check)


def run(plan, calendar, check=lambda: None, locked=None, *, in_sample=False):
    return segment(
        plan, ft.panel(plan, calendar), Sandbox, check, locked, in_sample=in_sample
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
            params=locked.get("parameters", getattr(plan, "parameters", {})),
        )
        return weights, vm.logs
