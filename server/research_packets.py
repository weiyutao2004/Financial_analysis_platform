"""Content-addressed public market inputs. Never store strategies in this table."""

import json
import zlib

from fastapi import HTTPException
from sqlalchemy import Column, LargeBinary, String, Table, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from hengchuan_core.snapshot import freeze, thaw

from . import etf_features as ft
from . import store

packets = Table(
    "research_packets",
    store.schema,
    Column("id", String, primary_key=True),
    Column("payload", LargeBinary, nullable=False),
)


def archive(db, packet):
    stmt = (pg_insert if db.dialect.name == "postgresql" else sqlite_insert)(packets)
    db.execute(
        stmt.values(
            id=packet["id"],
            payload=zlib.compress(
                json.dumps(packet["data"], sort_keys=True, allow_nan=False).encode()
            ),
        ).on_conflict_do_nothing(index_elements=["id"])
    )


def read(ident):
    with store.engine.connect() as db:
        blob = db.scalar(select(packets.c.payload).where(packets.c.id == ident))
    if blob:
        packet = {"id": ident, "data": json.loads(zlib.decompress(blob))}
        thaw(packet)
        return packet


def resolve(cfg, ident=None, calendar=None):
    if ident:
        packet = read(ident)
        if packet:
            data = packet["data"]
            if data["versions"] != cfg.versions or data["snapshot"] != cfg.snapshot:
                raise HTTPException(409, "快照标的、行情版本或曲线不匹配")
            return packet
    p = ft.panel(cfg, calendar)
    packet = freeze(cfg.versions, cfg.snapshot, p)
    if ident and packet["id"] != ident:
        raise HTTPException(409, "历史快照不存在或内容已更新，不能用当前数据替代")
    return packet
