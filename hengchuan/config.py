"""Read only the project's local .env file. Process settings take precedence."""

import os
from pathlib import Path


def settings(path=None):
    env = {}
    path = Path(path or ".env")
    if path.is_file():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            k, sep, v = line.strip().removeprefix("export ").partition("=")
            k = k.strip()
            if sep and k.startswith("HENGCHUAN_") and k.isidentifier():
                v = v.strip()
                if v[:1] in ("'", '"') and v[0] == v[-1]:
                    v = v[1:-1]
                env[k] = v
    env.update({k: v for k, v in os.environ.items() if k.startswith("HENGCHUAN_")})
    return env


def require(*names):
    env = settings()
    keys = ["HENGCHUAN_" + n for n in ("URL", *names)]
    missing = [k for k in keys if not env.get(k)]
    if missing:
        raise ValueError("请在 .env 配置 " + ", ".join(missing))
    return [env[k] for k in keys]
