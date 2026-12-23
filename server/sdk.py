"""Build portable, reproducible wheels from the exact modules this release imports."""

import base64
import hashlib
import io
import json
from functools import lru_cache
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from fastapi import APIRouter, HTTPException, Response
from sqlalchemy import JSON, Column, LargeBinary, String, Table, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from hengchuan_core import ENGINE_VERSION, REPORT_VERSION, SDK_VERSION, STRATEGY_API

from . import store

router = APIRouter(prefix="/api/sdk")
releases = Table(
    "sdk_releases",
    store.schema,
    Column("version", String, primary_key=True),
    Column("info", JSON, nullable=False),
    Column("kit", LargeBinary, nullable=False),
)


def pack(files):
    buf = io.BytesIO()
    with ZipFile(buf, "w") as z:
        for key, content in sorted(files.items()):
            info = ZipInfo(key)
            info.external_attr = (0o100755 if key.endswith(".sh") else 0o100644) << 16
            z.writestr(info, content, compress_type=ZIP_DEFLATED)
    return buf.getvalue()


# Do not publish a researcher's stray scripts, local overrides or private examples.
MODULES = {
    "hengchuan_core": (
        "__init__",
        "contracts",
        "ledger",
        "factors",
        "engine",
        "snapshot",
        "parity",
        "wasi",
        "wasi_guest",
        "wasm_host",
    ),
    "hengchuan": (
        "__init__",
        "__main__",
        "client",
        "config",
        "install_runtime",
        "research",
        "runtime",
        "verification",
    ),
}


def wheel(package, name, version, requires):
    # Explicit package boundary. Never include data/, .env, user projects or server modules.
    files = {
        f"{package}/{part}.py": (store.root / package / f"{part}.py").read_bytes()
        for part in MODULES[package]
    }
    tag = f"{name}-{version}"
    info = tag + ".dist-info/"
    meta = f"Metadata-Version: 2.1\nName: {name}\nVersion: {version}\nRequires-Python: >=3.12\n"
    files[info + "METADATA"] = (
        meta + "".join("Requires-Dist: " + d + "\n" for d in requires)
    ).encode()
    files[info + "WHEEL"] = (
        b"Wheel-Version: 1.0\nGenerator: hengchuan\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    )
    record = []
    for path, data in sorted(files.items()):
        value = (
            base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
        )
        record.append(f"{path},sha256={value},{len(data)}")
    files[info + "RECORD"] = ("\n".join(record + [info + "RECORD,,", ""])).encode()
    return {"packages/" + tag + "-py3-none-any.whl": pack(files)}


@lru_cache(maxsize=1)
def current():
    root = store.root
    files = wheel(
        "hengchuan_core",
        "hengchuan_core",
        ENGINE_VERSION,
        ["pydantic==2.13.4", "numpy==2.5.5"],
    )
    files.update(
        wheel(
            "hengchuan",
            "hengchuan_sdk",
            SDK_VERSION,
            ["hengchuan-core==" + ENGINE_VERSION, "httpx==0.28.1", "wasmtime==51.0.0"],
        )
    )
    for key in (
        "install.sh",
        "install.bat",
        "requirements.lock",
        ".env.example",
        "bootstrap.py",
    ):
        files[key] = (root / "kit" / key).read_bytes()
    for name in ("ridge", "momentum", "duration", "multi_factor"):
        files[f"strategies/{name}.py"] = (
            root / "kit" / "strategies" / f"{name}.py"
        ).read_bytes()
    for name in (
        "run_backtest",
        "download_data",
        "hosted",
        "local_agent",
        "local_upload",
        "verify_result",
    ):
        files[f"examples/{name}.py"] = (root / "examples" / f"{name}.py").read_bytes()
    files["README.md"] = (root / "LOCAL_SDK.md").read_bytes()
    files["docs/PythonAPI.md"] = (root / "client/src/PythonAPI.md").read_bytes()
    details = {
        "sdk": SDK_VERSION,
        "engine": ENGINE_VERSION,
        "api": STRATEGY_API,
        "report": REPORT_VERSION,
        "python": "3.12",
        "runtime": "CPython WASI 3.14.11",
        "wasmtime": "51.0.0",
    }
    files["VERSION.json"] = json.dumps(
        {
            **details,
            "files": {k: hashlib.sha256(b).hexdigest() for k, b in files.items()},
        },
        sort_keys=True,
        indent=2,
    ).encode()
    kit = pack(files)
    return {**details, "sha256": hashlib.sha256(kit).hexdigest(), "size": len(kit)}, kit


def publish():
    info, kit = current()
    with store.engine.begin() as db:
        row = db.scalar(
            select(releases.c.info).where(releases.c.version == SDK_VERSION)
        )
        if row is None:
            insert = pg_insert if db.dialect.name == "postgresql" else sqlite_insert
            db.execute(
                insert(releases)
                .values(version=SDK_VERSION, info=info, kit=kit)
                .on_conflict_do_nothing()
            )
            row = db.scalar(
                select(releases.c.info).where(releases.c.version == SDK_VERSION)
            )
        if row != info:
            raise HTTPException(409, "SDK 同版本内容已变化，请发布新版本")
    return info


@router.get("/manifest")
def manifest():
    return publish()


@router.get("/compatibility")
def compatibility(sdk: str, engine: str):
    return {
        "match": (sdk, engine) == (SDK_VERSION, ENGINE_VERSION),
        "current": manifest(),
    }


@router.get("/releases")
def listing():
    publish()
    with store.engine.connect() as db:
        return list(
            db.scalars(select(releases.c.info).order_by(releases.c.version.desc()))
        )


@router.get("/download/{version}")
def download(version: str):
    if version == SDK_VERSION:
        publish()
    with store.engine.connect() as db:
        row = db.execute(select(releases).where(releases.c.version == version)).first()
    if not row:
        raise HTTPException(404, "未归档此版本")
    if hashlib.sha256(row.kit).hexdigest() != row.info["sha256"]:
        raise HTTPException(409, "Kit 校验失败")
    return Response(
        row.kit,
        media_type="application/zip",
        headers={
            "Content-Disposition": f"attachment; filename=Hengchuan-Research-Kit-{row.version}.zip"
        },
    )
