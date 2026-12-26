import os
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
                from . import rate_data

                data["rates"] = rate_data.visible(data["rates"])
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


def save_market(data):
    with engine.begin() as conn:
        result = conn.execute(insert(snapshots).values(asof=data["asof"], payload=data))
        saved = dict(data, id=result.inserted_primary_key[0])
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
