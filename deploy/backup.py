"""Run under hengchuan-backup.service. Publish only validated, complete backups."""

import os
import shutil
import sqlite3
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy.engine import make_url


def postgres(url, out):
    # Never expose the connection string as a command argument.
    env = {
        k: v
        for k, v in os.environ.items()
        if k.startswith("PG") or k in {"PATH", "HOME", "LANG"}
    }
    for key, value in {
        "PGHOST": url.host,
        "PGPORT": url.port,
        "PGDATABASE": url.database,
        "PGUSER": url.username,
        "PGPASSWORD": url.password,
    }.items():
        if value is not None:
            env[key] = str(value)
    if not url.database:
        raise ValueError("Missing database name")
    for key, value in url.query.items():
        if key not in {
            "sslmode",
            "sslrootcert",
            "sslcert",
            "sslkey",
            "host",
            "port",
            "connect_timeout",
        } or not isinstance(value, str):
            raise ValueError("Unsupported pg_dump connection parameter")
        env["PG" + key.upper()] = value
    subprocess.run(
        ["pg_dump", "--no-password", "--format=custom", "--file", str(out)],
        env=env,
        check=True,
    )
    subprocess.run(["pg_restore", "--file=/dev/null", str(out)], env=env, check=True)


def backup(root, target):
    os.umask(0o077)
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    source = make_url(
        os.environ.get("DATABASE_URL", "sqlite:///" + str(root / "data/bonds.db"))
    )
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    folder = target / ("hengchuan-" + stamp)
    with TemporaryDirectory(dir=target) as work:
        path = Path(work)
        if source.get_backend_name() == "postgresql":
            postgres(source, path / "database.dump")
        elif source.get_backend_name() == "sqlite" and source.database:
            db = Path(source.database).resolve()
            with (
                sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as reader,
                sqlite3.connect(path / "bonds.db") as writer,
            ):
                reader.backup(writer)
                if writer.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise RuntimeError("Backup integrity check failed")
            reader.close()
            writer.close()
        else:
            raise ValueError("Use SQLite or PostgreSQL")
        enc = root / "data/oanda.enc"
        if enc.is_file():
            shutil.copyfile(enc, path / enc.name)
        path.rename(folder)
    print(folder)
    return folder


if __name__ == "__main__":
    backup(
        Path(__file__).resolve().parents[1],
        Path(os.environ.get("STATE_DIRECTORY", "/var/lib/hengchuan-backup")),
    )
