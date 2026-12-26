import os
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import (
    JSON,
    Column,
    Integer,
    MetaData,
    String,
    Table,
    create_engine,
    insert,
    inspect,
    select,
    update,
)
from sqlalchemy.exc import IntegrityError

from . import paper

root = Path(__file__).resolve().parents[1]
(root / "data").mkdir(exist_ok=True)
engine = create_engine(
    os.getenv("DATABASE_URL", f"sqlite:///{root}/data/bonds.db"), pool_pre_ping=True
)
schema = MetaData()
snapshots = Table(
    "snapshots",
    schema,
    Column("id", Integer, primary_key=True),
    Column("asof", String),
    Column("payload", JSON),
)
books = Table(
    "books",
    schema,
    Column("name", String, primary_key=True),
    Column("version", Integer),
    Column("payload", JSON),
)


simulations = Table(
    "simulations",
    schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, nullable=False, index=True),
    Column("kind", String, nullable=False),
    Column("version", Integer, nullable=False),
    Column("payload", JSON, nullable=False),
    sqlite_autoincrement=True,
)
research_log = Table(
    "research_log",
    schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, nullable=False, index=True),
    Column("payload", JSON, nullable=False),
)


# Nonzero deadlines block login. Zero keeps restored ledgers frozen until consent.
pauses = Table(
    "user_pauses",
    schema,
    Column("owner", String, primary_key=True),
    Column("deadline", Integer, nullable=False),
)


def market(snapshot_id=None):
    query = select(snapshots).order_by(snapshots.c.id.desc()).limit(1)
    if snapshot_id is not None:
        query = query.where(snapshots.c.id == snapshot_id)
    with engine.connect() as conn:
        row = conn.execute(query).first()
        if row:
            data = dict(row.payload, id=row.id)
            if data.get("rates"):
                from . import rate_config, rate_data

                data["rates"] = rate_data.visible(
                    data["rates"], rate_config.read(conn)[0]
                )
            return data


def versions():
    with engine.connect() as conn:
        return [
            dict(row)
            for row in conn.execute(
                select(snapshots.c.id, snapshots.c.asof)
                .order_by(snapshots.c.id.desc())
                .limit(50)
            ).mappings()
        ]


def initialize():
    # Refuse incompatible layouts before creating tables or starting workers.
    # Never reset a database on the operator's behalf.
    with engine.begin() as db:
        tables = set(inspect(db).get_table_names())
        if {"user_invites", "etf_experiments"} & tables or (
            "intraday_accounts" in tables and "intraday_orders" not in tables
        ):
            raise RuntimeError(
                "此数据库不兼容 v0.19。请保留原库，使用空数据库重新部署。"
            )
        schema.create_all(db)


SNAPSHOT_SCHEMA_VERSION = 2
MODULE_VERSIONS = {"credit": 1, "benchmarks": 1, "rates": 2}


class ChangedSnapshot(RuntimeError):
    pass


def core_snapshot():
    """A rates-only publication must not change the daily strategy input."""
    with engine.connect() as db:
        row = db.execute(
            select(snapshots.c.id, snapshots.c.payload["market_snapshot"].as_integer())
            .order_by(snapshots.c.id.desc())
            .limit(1)
        ).first()
    return (row[1] or row[0]) if row else None


def save_market(data, *, kind="daily", expected=None):
    data = dict(data)
    data.pop("id", None)
    if kind not in ("repair", "backfill"):
        data.pop("market_snapshot", None)
        data.pop("market_asof", None)
    data.update(
        schema_version=SNAPSHOT_SCHEMA_VERSION,
        modules={
            k: v for k, v in MODULE_VERSIONS.items() if data.get(k, {}).get("reports")
        },
        publication_type=kind,
    )
    with engine.begin() as conn:
        # Serialize the latest-ID check with the insert, including command-line writers.
        if conn.dialect.name == "sqlite":
            conn.exec_driver_sql("BEGIN IMMEDIATE")
        elif conn.dialect.name == "postgresql":
            conn.exec_driver_sql("LOCK TABLE snapshots IN SHARE ROW EXCLUSIVE MODE")
        parent = conn.scalar(
            select(snapshots.c.id).order_by(snapshots.c.id.desc()).limit(1)
        )
        if expected is not None and (parent or 0) != expected:
            raise ChangedSnapshot("快照已更新，需要重新检查")
        data["parent_snapshot"] = parent
        result = conn.execute(insert(snapshots).values(asof=data["asof"], payload=data))
        saved = dict(data, id=result.inserted_primary_key[0])
        if kind != "daily":
            return saved
        # One transaction for the fixing and revaluation of every personal book.
        rows = conn.execute(
            select(simulations)
            .where(
                simulations.c.kind == "paper",
                simulations.c.owner.not_in(select(pauses.c.owner)),
            )
            .with_for_update()
        ).all()
        for row in rows:
            paper.advance(row.payload, saved)
            conn.execute(
                update(simulations)
                .where(simulations.c.id == row.id)
                .values(payload=row.payload, version=row.version + 1)
            )
        return saved


def publish_rates(parent, panel, *, kind="repair"):
    """Only append a new snapshot when observations or the installed catalog change."""
    if kind not in ("backfill", "repair"):
        raise ValueError("补全操作类型无效")
    previous = parent.get("rates") or {}
    if not any(panel["series"].values()):
        return parent
    if (
        parent.get("schema_version", 0) >= SNAPSHOT_SCHEMA_VERSION
        and parent.get("modules", {}).get("rates", 0) >= MODULE_VERSIONS["rates"]
        and previous.get("series") == panel["series"]
        and previous.get("reports", {}).keys() == panel["reports"].keys()
    ):
        return parent
    data = dict(
        parent,
        rates=panel,
        asof=datetime.now(UTC).isoformat(),
        market_asof=parent.get("market_asof", parent["asof"]),
        market_snapshot=parent.get("market_snapshot", parent["id"]),
    )
    return save_market(data, kind=kind, expected=parent["id"])


def read_book(name):
    with engine.connect() as conn:
        row = conn.execute(select(books).where(books.c.name == name)).first()
        return (
            dict(row.payload, version=row.version)
            if row
            else {"version": 0, "bonds": []}
        )


def save_book(name, version, payload):
    try:
        with engine.begin() as conn:
            if version == 0:
                conn.execute(
                    insert(books).values(name=name, version=1, payload=payload)
                )
            else:
                res = conn.execute(
                    update(books)
                    .where(books.c.name == name, books.c.version == version)
                    .values(payload=payload, version=version + 1)
                )
                if res.rowcount != 1:
                    return False
            return True
    except IntegrityError:
        return False
