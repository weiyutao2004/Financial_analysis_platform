"""Bootstrap the local terminal using only the Python standard library."""

import argparse
import hashlib
import http.client
import os
import shutil
import signal
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

import desktop

ROOT = Path(__file__).resolve().parent
CLIENT = ROOT / "client"
VENV = ROOT / ".venv"
BIN = VENV / ("Scripts" if os.name == "nt" else "bin")
PYTHON = BIN / ("python.exe" if os.name == "nt" else "python")
HOST = "127.0.0.1"


@contextmanager
def startup_lock():
    """Serialize installers. The OS releases the lock even after a crash."""
    folder = ROOT / "data"
    folder.mkdir(exist_ok=True)
    with (folder / ".startup.lock").open("a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt

                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError("另一个窗口正在启动，请等待其完成后再试。") from exc
        yield


def pip_install(*args):
    subprocess.run(
        [
            PYTHON,
            "-m",
            "pip",
            "--disable-pip-version-check",
            "--no-input",
            "install",
            *args,
        ],
        check=True,
    )


def prepare_python():
    print("检查 Python 虚拟环境和服务端依赖…", flush=True)
    if not PYTHON.is_file():
        subprocess.run([sys.executable, "-m", "venv", VENV], check=True)
    check = "import sys; sys.exit(not (sys.version_info >= (3, 11) and sys.prefix != sys.base_prefix))"
    if subprocess.run([PYTHON, "-c", check], check=False).returncode:
        raise RuntimeError("项目的 .venv 无效或版本过旧。请移走该目录后重新启动。")
    if subprocess.run(
        [PYTHON, "-c", "import pip"], stderr=subprocess.DEVNULL, check=False
    ).returncode:
        subprocess.run([PYTHON, "-m", "ensurepip"], check=True)
    pip_install("-q", "-r", "requirements.txt")


def npm_path():
    # Vite 7 supports Node 20.19+ on the 20.x line and Node >=22.12.
    node = shutil.which("node")
    npm = shutil.which("npm")
    if node and npm:
        try:
            version = subprocess.check_output(
                [node, "--version"], text=True, timeout=10
            )
            major, minor = map(int, version.strip().lstrip("v").split(".")[:2])
            if (major == 20 and minor >= 19) or (major, minor) >= (22, 12):
                subprocess.run(
                    [npm, "--version"],
                    check=True,
                    timeout=10,
                    stdout=subprocess.DEVNULL,
                )
                return npm
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    print("未检测到兼容的 Node.js 和 npm，正在 .venv 内安装 Node.js 24…", flush=True)
    pip_install("--only-binary=:all:", "nodejs-wheel==24.19.0")
    return BIN / ("npm.exe" if os.name == "nt" else "npm")


def fingerprint():
    """Include build outputs so deleting a bundle will also trigger a rebuild."""
    files = [
        CLIENT / name
        for name in (
            "index.html",
            "package.json",
            "package-lock.json",
            "tsconfig.json",
            "vite.config.ts",
        )
    ]
    for folder in ("src", "public", "dist"):
        files.extend(sorted(p for p in (CLIENT / folder).rglob("*") if p.is_file()))
    digest = hashlib.sha256()
    for path in files:
        digest.update(path.relative_to(CLIENT).as_posix().encode())
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def prepare_client():
    stamp = VENV / ".bond-client"
    index = CLIENT / "dist/index.html"
    if index.is_file() and stamp.is_file() and stamp.read_text() == fingerprint():
        print("客户端已是最新版本。", flush=True)
        return
    os.environ["PATH"] = str(BIN) + os.pathsep + os.environ.get("PATH", "")
    npm = npm_path()
    print("安装客户端依赖并构建界面…", flush=True)
    subprocess.run(
        [npm, "ci", "--include=dev", "--no-audit", "--no-fund"], cwd=CLIENT, check=True
    )
    subprocess.run([npm, "run", "build"], cwd=CLIENT, check=True)
    if not index.is_file():
        raise RuntimeError("构建后缺少 client/dist/index.html。")
    stamp.write_text(fingerprint())


def running(port):
    """Only reuse this app's HTTP service, including its login challenge."""
    connection = http.client.HTTPConnection(HOST, port, timeout=3)
    try:
        connection.request("GET", "/")
        response = connection.getresponse()
        if (
            response.status == 401
            and response.getheader("WWW-Authenticate") == 'Basic realm="BondDesk"'
        ):
            return True
        if (
            response.status == 200
            and "<title>衡川研究 · 多市场终端</title>".encode() in response.read(16384)
        ):
            return True
    except ConnectionRefusedError:
        return False
    except (OSError, http.client.HTTPException):
        pass
    finally:
        connection.close()
    raise RuntimeError(f"端口 {port} 已占用或服务异常，请用 --port 指定其他端口。")


def start(port, open_client):
    address = f"http://{HOST}:{port}"
    server = None
    try:
        with startup_lock():
            if running(port):
                print("已找到运行中的衡川研究服务。")
            else:
                prepare_python()
                prepare_client()
                print("启动服务器，首次同步行情可能需要几分钟…", flush=True)
                server = subprocess.Popen([PYTHON, "-m", "server", "--port", str(port)])
                deadline = time.monotonic() + 300
                while not running(port):
                    if server.poll() is not None:
                        raise RuntimeError(
                            f"服务器提前退出（{server.returncode}），请检查上方日志。"
                        )
                    if time.monotonic() >= deadline:
                        raise RuntimeError("等候服务器超时，请检查网络与数据库连接。")
                    time.sleep(0.4)

        print(f"服务已就绪  {address}", flush=True)
        if open_client:
            try:
                desktop.launch(address)
            except (OSError, SystemExit) as exc:
                print(f"无法打开客户端（{exc}）。请在浏览器访问 {address}", flush=True)
        if server is not None:
            print("请保持此窗口打开，按 Ctrl+C 停止服务器。", flush=True)
            return server.wait()
        return 0
    finally:
        if server is not None and server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


def main():
    parser = argparse.ArgumentParser(description="衡川研究一键启动")
    parser.add_argument("--port", type=int, default=8765, help="本地端口，默认 8765")
    parser.add_argument("--no-browser", action="store_true", help="仅启动服务器")
    tools = parser.add_mutually_exclusive_group()
    tools.add_argument("--oanda-setup", action="store_true", help="配置模拟行情并退出")
    tools.add_argument("--oanda-check", action="store_true", help="检查模拟行情并退出")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口范围为 1–65535")
    os.chdir(ROOT)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        if args.oanda_setup or args.oanda_check:
            with startup_lock():
                prepare_python()
            option = "--setup" if args.oanda_setup else "--check"
            return subprocess.run(
                [PYTHON, "-m", "server.oanda", option], check=False
            ).returncode
        return start(args.port, not args.no_browser)
    except KeyboardInterrupt:
        return 0
    except (OSError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"启动失败：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    if sys.version_info < (3, 11):  # noqa: UP036 - may run outside the project environment
        sys.exit("请安装 Python 3.11 或更高版本，推荐 Python 3.12。")
    sys.exit(main())
