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
    select,
    update,
)
from sqlalchemy.exc import IntegrityError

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


def market(snapshot_id=None):
    query = select(snapshots).order_by(snapshots.c.id.desc()).limit(1)
    if snapshot_id is not None:
        query = query.where(snapshots.c.id == snapshot_id)
    with engine.connect() as conn:
        row = conn.execute(query).first()
        if row:
            return dict(row.payload, id=row.id)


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


def save_market(data):
    with engine.begin() as conn:
        result = conn.execute(insert(snapshots).values(asof=data["asof"], payload=data))
        return dict(data, id=result.inserted_primary_key[0])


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
