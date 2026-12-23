"""Install the same CPython/WASI image as the official Kit, in the server data directory."""

from pathlib import Path

from hengchuan.install_runtime import install
from hengchuan_core.wasi import command as guest_command

ROOT = Path(__file__).resolve().parents[1] / "data"
RUNTIME = ROOT / "cpython-wasi-3.14.11"


def command(directory=RUNTIME):
    return guest_command(directory)


def main():
    install(RUNTIME)


if __name__ == "__main__":
    main()
