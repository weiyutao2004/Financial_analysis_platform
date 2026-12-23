"""Transport the exact adjusted rows consumed by the engine, including warmup days."""

import json
from pathlib import Path

from .engine import digest
from .factors import Panel


def freeze(versions, snapshot, panel):
    data = {
        "format": 1,
        "versions": versions,
        "snapshot": snapshot,
        "books": panel.books,
        "calendar": panel.days,
        "curves": panel.curves,
    }
    return {"id": digest(data), "data": data}


def thaw(packet):
    data = packet["data"]
    if data["format"] != 1 or digest(data) != packet["id"]:
        raise ValueError("快照校验失败，请重新下载")
    dates = data["calendar"]
    if (
        not dates
        or sorted(set(dates)) != dates
        or set(data["books"]) != set(data["versions"])
    ):
        raise ValueError("交易日历或标的错误")
    return Panel(data["books"], dates, data["curves"])


def load(path):
    packet = json.loads(Path(path).read_text(encoding="utf-8"))
    thaw(packet)
    return packet
