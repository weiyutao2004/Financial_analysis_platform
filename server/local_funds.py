"""Explicit administrator-provided fund histories, scoped to each market snapshot."""

import csv
import hashlib
from datetime import date

from .backtest import Files, imports

PREFIX = "LOCAL-"


def load(directory, research, today):
    # Only public market history belongs here. Uploaded client files never reach this folder.
    for group in ("funds", "reports", "alternateFunds"):
        items = research.get(group, {})
        for key in list(items):
            if key.startswith(PREFIX):
                del items[key]
    if not directory.is_dir() or directory.is_symlink():
        return
    files = sorted(directory.glob("*.csv"))
    for i, path in enumerate(files, 1):
        if path.is_symlink() or not path.is_file():
            continue
        key = f"LOCAL-ERROR-{i}"
        name = f"本地基金 CSV · 第 {i} 份"
        error = ""
        digest = None
        rows = []
        try:
            with path.open("rb") as stream:
                raw = stream.read(250001)
            if len(raw) > 250000 or not raw.strip():
                raise ValueError("文件为空或超过 250 KB")
            digest = hashlib.sha256(raw).hexdigest()
            funds = imports(Files(income=raw.decode("utf-8-sig")), today)["funds"]
            if not funds:
                raise ValueError("缺少基金记录")
            product = next(iter(funds.values()))
            code = f"{PREFIX}{product['currency']}-{product['name']}"
            if code in research["funds"]:
                raise ValueError("本地币种及份额代码重复，保留首份文件")
            key = code
            product["source"] = key
            research["funds"][key] = product
            rows = product["rows"]
            name = "本地基金 · " + key[len(PREFIX) :]
        except UnicodeDecodeError:
            error = "请使用 UTF-8 CSV"
        except (ValueError, csv.Error, OverflowError) as exc:
            error = str(exc)[:90]
        except OSError:
            error = "无法读取文件"
        last = rows[-1]["day"] if rows else None
        state = (
            "不可用"
            if error
            else "已过期"
            if (today - date.fromisoformat(last)).days > 5
            else "格式通过"
        )
        research["reports"][key] = {
            "name": name,
            "state": state,
            "url": "",
            "count": len(rows),
            "last": last,
            "error": error,
            "sha256": digest,
        }
