"""JSON-only guest transport. Never executes strategies in the host interpreter."""

import json
import os
import selectors
import subprocess
import sys
from pathlib import Path
from time import monotonic

from .engine import check_json


def command(directory):
    directory = Path(directory).resolve()
    return {
        "args": [
            sys.executable,
            "-I",
            str(Path(__file__).with_name("wasm_host.py")),
            str(directory),
        ],
        "cwd": directory.parent,
        "env": {
            "XDG_CACHE_HOME": str(directory.parent / "cache"),
            "RAYON_NUM_THREADS": "2",
        },
        "close_fds": True,
    }


class Sandbox:
    def __init__(self, directory, check=lambda: None):
        self.directory = Path(directory)
        self.check = check
        self.logs = []
        self.deadline = monotonic() + 75
        self.total = 0

    def __enter__(self):
        if sys.platform != "linux" or not (self.directory / "python.wasm").is_file():
            raise ValueError("隔离运行环境未安装或已停用")
        self.check()
        self.proc = subprocess.Popen(
            **command(self.directory),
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
