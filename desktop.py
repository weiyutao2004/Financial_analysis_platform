"""Open a dedicated Chromium application window for an existing Bond Desk server."""

import os
import shutil
import subprocess
import sys
import webbrowser
from pathlib import Path
from urllib.parse import urlparse


def browser():
    candidates = ["msedge", "google-chrome", "chromium", "chromium-browser"]
    if sys.platform == "darwin":
        candidates += [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
    if os.name == "nt":
        for folder in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
            root = os.getenv(folder)
            if root:
                candidates.extend(
                    [
                        str(Path(root) / "Microsoft/Edge/Application/msedge.exe"),
                        str(Path(root) / "Google/Chrome/Application/chrome.exe"),
                    ]
                )
    return next((shutil.which(name) for name in candidates if shutil.which(name)), None)


def launch(url):
    parsed = urlparse(url)
    if not parsed.hostname or not (
        parsed.scheme == "https"
        or (
            parsed.scheme == "http"
            and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        )
    ):
        raise SystemExit("请为远程服务使用 HTTPS 地址")
    exe = browser()
    if exe:
        subprocess.Popen([exe, "--app=" + url, "--window-size=1440,960"])
    elif not webbrowser.open(url):
        raise SystemExit("无法找到浏览器")


if __name__ == "__main__":
    launch(os.getenv("BOND_SERVER", "http://127.0.0.1:8765"))
