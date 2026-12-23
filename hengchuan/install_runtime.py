"""Optional offline-capable installer for the strategy CPython image."""

import hashlib
import os
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

import httpx

from hengchuan_core.wasi import command

from .config import settings


def directory():
    return Path(
        settings().get("HENGCHUAN_RUNTIME")
        or Path(sys.prefix) / "hengchuan" / "cpython-wasi-3.14.11"
    ).resolve()


URL = "https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.14.11/python-3.14.11-wasi_sdk-24.zip"
DIGEST = "b14b2a33a64ab8b48cc21ab0fcc87d6164de8b60edb174d75a031ccea5112a81"


def install(runtime):
    root = runtime.parent
    if sys.platform != "linux":
        raise SystemExit("The isolated runner requires Linux")
    root.mkdir(parents=True, exist_ok=True)
    if not runtime.exists():
        blob = (
            Path(sys.argv[1]).read_bytes()
            if len(sys.argv) > 1
            else httpx.get(URL, timeout=120, follow_redirects=True)
            .raise_for_status()
            .content
        )
        if hashlib.sha256(blob).hexdigest() != DIGEST:
            raise SystemExit("Unexpected CPython download")
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            archive = Path(tmp) / "image.zip"
            archive.write_bytes(blob)
            tree = Path(tmp) / "python"
            with zipfile.ZipFile(archive) as z:
                z.extractall(tree)
            os.rename(tree, runtime)
    out = subprocess.run(
        **command(runtime),
        input=b'{"check":true}\n',
        stdout=subprocess.PIPE,
        timeout=80,
        check=True,
    )
    if out.stdout.strip() != b"wasi-ready":
        raise SystemExit("WASI self-test failed")
    print("CPython WASI 3.14.11 ready")


if __name__ == "__main__":
    install(directory())
