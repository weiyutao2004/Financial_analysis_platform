"""Dedicated child process. Instantiate only the pinned CPython Wasm image."""

import hashlib
import sys
from pathlib import Path

import wasmtime as w


def main():
    from resource import RLIMIT_CORE, RLIMIT_CPU, setrlimit

    setrlimit(RLIMIT_CORE, (0, 0))
    setrlimit(RLIMIT_CPU, (50, 55))
    path = Path(sys.argv[1])
    binary = (path / "python.wasm").read_bytes()
    if (
        hashlib.sha256(binary).hexdigest()
        != "00805eb5041171135caa2f6b1412312f90f20649c9175004aba6e34c4445368f"
    ):
        raise ValueError("Unexpected Wasm image")
    config = w.Config()
    config.consume_fuel = True
    config.cache = True
    config.wasm_threads = False
    config.cranelift_opt_level = "speed"
    engine = w.Engine(config)
    store = w.Store(engine)
    store.set_limits(memory_size=192 * 1024**2, instances=2, memories=2)
    store.set_fuel(6_000_000_000)
    wasi = w.WasiConfig()
    wasi.argv = [
        "/runtime/python",
        "-B",
        "-S",
        "-u",
        "-c",
        Path(__file__).with_name("wasi_guest.py").read_text(encoding="utf8"),
    ]
    wasi.env = [
        ("PYTHONHOME", "/runtime"),
        ("PYTHONHASHSEED", "7"),
        ("PYTHONUTF8", "1"),
    ]
    wasi.preopen_dir(str(path / "lib"), "/runtime/lib", fs_mutable=False)
    wasi.inherit_stdin()
    wasi.inherit_stdout()
    wasi.inherit_stderr()
    store.set_wasi(wasi)
    linker = w.Linker(engine)
    linker.define_wasi()
    module = w.Module(engine, binary)
    instance = linker.instantiate(store, module)
    try:
        instance.exports(store)["_start"](store)
    except w.ExitTrap as e:
        if e.code:
            raise


if __name__ == "__main__":
    main()
