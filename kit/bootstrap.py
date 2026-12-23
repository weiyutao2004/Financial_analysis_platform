"""Offline engine wheels are distributed with the Kit. Dependencies can use a pip cache."""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
if sys.version_info[:2] != (3, 12):
    raise SystemExit("Use CPython 3.12")
manifest = json.loads((root / "VERSION.json").read_text(encoding="utf-8"))
for name, digest in manifest["files"].items():
    if hashlib.sha256((root / name).read_bytes()).hexdigest() != digest:
        raise SystemExit("Kit file mismatch: " + name)
wheels = [str(root / k) for k in manifest["files"] if k.endswith(".whl")]
subprocess.run(
    [
        sys.executable,
        "-m",
        "pip",
        "install",
        "-r",
        str(root / "requirements.lock"),
        *wheels,
    ],
    check=True,
)
if "--native" not in sys.argv:
    subprocess.run(
        [sys.executable, "-m", "hengchuan.install_runtime", *sys.argv[1:]], check=True
    )
subprocess.run(
    [sys.executable, "-m", "hengchuan", "check", manifest["sdk"], manifest["engine"]],
    check=True,
)
