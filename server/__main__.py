"""Local server with optional embedded PostgreSQL for development."""

import argparse
import os
from contextlib import ExitStack
from pathlib import Path

import uvicorn


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--postgres", action="store_true", help="Use pgserver for local PostgreSQL"
    )
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    if not (root / "client/dist/index.html").exists():
        raise SystemExit("请先在 client 目录执行 npm ci 和 npm run build")
    with ExitStack() as stack:
        if args.postgres:
            if os.environ.get("DATABASE_URL"):
                raise SystemExit("已指定 DATABASE_URL，请省略 --postgres")
            directory = root / "data"
            directory.mkdir(mode=0o700, exist_ok=True)
            if os.name == "posix":
                os.environ.setdefault("XDG_RUNTIME_DIR", str(directory))
            import pgserver

            server = stack.enter_context(pgserver.get_server(directory / "pg"))
            os.environ["DATABASE_URL"] = server.get_uri().replace(
                "postgresql://", "postgresql+psycopg://"
            )
        from . import accounts, store, sync

        store.initialize()
        if not accounts.PUBLIC:
            accounts.setup()
        if not {"credit", "benchmarks"}.issubset(store.market() or {}):
            print("初次启动，正在采集公开数据…", flush=True)
            try:
                sync.sync()
            except sync.SourcesUnavailable as exc:
                print(str(exc), flush=True)
        uvicorn.run(
            "server.main:app",
            host="127.0.0.1",
            port=args.port,
            # Opt in only after the local proxy overwrites forwarded headers.
            proxy_headers=accounts.PUBLIC and os.getenv("BOND_TRUST_PROXY") == "1",
            forwarded_allow_ips="127.0.0.1",
        )


if __name__ == "__main__":
    main()
