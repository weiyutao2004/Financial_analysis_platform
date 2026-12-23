"""Local-only adapter. Native mode is an explicit opt-in for trusted code."""

import json
import random

from hengchuan_core import wasi, wasi_guest
from hengchuan_core.engine import check_json


def isolated(check):
    from .install_runtime import directory

    return wasi.Sandbox(directory(), check)


def adapter(mode):
    if mode == "wasi":
        return isolated
    if mode == "native":
        return Native
    raise ValueError("runtime must be wasi or native")


def copy_json(value):
    check_json(value)
    return json.loads(json.dumps(value, allow_nan=False))


class Native:
    def __init__(self, check):
        self.check = check
        self.logs = []
        self.env = {"__name__": "strategy", "print": self.log}

    def log(self, *args, **kw):
        if len(self.logs) < 100:
            self.logs.append(" ".join(map(str, args))[:250])

    def __enter__(self):
        self.state = random.getstate()
        random.seed(42)
        return self

    def __exit__(self, *args):
        random.setstate(self.state)

    def ask(self, **data):
        self.check()
        if "source" in data:
            exec(compile(data["source"], "strategy.py", "exec"), self.env)  # noqa: S102 - explicitly selected local IDE mode
            return wasi_guest.declarations(self.env)
        op = data.pop("op")
        ctx = wasi_guest.Context(**copy_json(data))
        ctx.log = self.log
        if op == "train":
            return {"model": copy_json(self.env["train"](ctx))}
        return {"weights": copy_json(self.env["on_close"](ctx))}
