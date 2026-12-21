"""Optional offline-capable installer for the strategy CPython image."""

import hashlib
import os
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1] / "data"
RUNTIME = ROOT / "cpython-wasi-3.14.11"
URL = "https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.14.11/python-3.14.11-wasi_sdk-24.zip"
DIGEST = "b14b2a33a64ab8b48cc21ab0fcc87d6164de8b60edb174d75a031ccea5112a81"


def command(directory=RUNTIME):
    return {
        "args": [
            sys.executable,
            "-I",
            str(Path(__file__).with_name("wasm_host.py")),
            str(directory),
        ],
        "cwd": ROOT,
        "env": {"XDG_CACHE_HOME": str(ROOT / "cache"), "RAYON_NUM_THREADS": "2"},
        "close_fds": True,
    }


def main():
    if sys.platform != "linux":
        raise SystemExit("The isolated runner requires Linux")
    ROOT.mkdir(exist_ok=True)
    if not RUNTIME.exists():
        blob = (
            Path(sys.argv[1]).read_bytes()
            if len(sys.argv) > 1
            else httpx.get(URL, timeout=120, follow_redirects=True)
            .raise_for_status()
            .content
        )
        if hashlib.sha256(blob).hexdigest() != DIGEST:
            raise SystemExit("Unexpected CPython download")
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            archive = Path(tmp) / "image.zip"
            archive.write_bytes(blob)
            tree = Path(tmp) / "python"
            with zipfile.ZipFile(archive) as z:
                z.extractall(tree)
            os.rename(tree, RUNTIME)
    out = subprocess.run(
        **command(),
        input=b'{"check":true}\n',
        stdout=subprocess.PIPE,
        timeout=80,
        check=True,
    )
    if out.stdout.strip() != b"wasi-ready":
        raise SystemExit("WASI self-test failed")
    print("CPython WASI 3.14.11 ready")


if __name__ == "__main__":
    main()
