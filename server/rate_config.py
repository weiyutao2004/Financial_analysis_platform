"""Validated maintenance settings. Hard source and licensing boundaries stay server-side."""

import os

from pydantic import Field, model_validator
from sqlalchemy import JSON, Column, Integer, Table, insert, select, update

from . import store
from .analytics import Input

settings = Table(
    "rate_settings",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("config", JSON, nullable=False),
    Column("revision", Integer, nullable=False),
)


def ice_default():
    return (
        os.getenv("BOND_ICE_ENABLED", "0" if os.getenv("BOND_PUBLIC") == "1" else "1")
        == "1"
    )


class Policy(Input):
    backfill: bool = True
    repair: bool = True
    weekly: bool = True
    ice: bool | None = None
    fred: int = Field(2, ge=1, le=3, strict=True)
    parallel: int = Field(5, ge=1, le=10, strict=True)
    connect: int = Field(10, ge=1, le=30, strict=True)
    read: int = Field(30, ge=3, le=120, strict=True)
    retries: int = Field(3, ge=0, le=5, strict=True)
    backoff: int = Field(2, ge=1, le=15, strict=True)
    budget: int = Field(180, ge=30, le=900, strict=True)
    first: int = Field(15, ge=1, le=720, strict=True)
    second: int = Field(60, ge=5, le=1440, strict=True)
    cooldown: int = Field(360, ge=15, le=4320, strict=True)
    maxAge: int = Field(6, ge=1, le=30, strict=True)
    lprAge: int = Field(35, ge=28, le=90, strict=True)
    startYear: int = Field(2020, ge=2020, le=2100, strict=True)
    reviewYears: int = Field(1, ge=1, le=8, strict=True)

    @model_validator(mode="after")
    def validate_order(self):
        if not self.first <= self.second <= self.cooldown or self.budget < self.read:
            raise ValueError("补全间隔须依次递增，总时限不得短于读取超时")
        return self

    def limit(self, key):
        return self.lprAge if key.startswith("LPR") else self.maxAge

    def ice_enabled(self):
        if self.ice is None:
            return ice_default()
        return self.ice and os.getenv("BOND_ICE_ENABLED", "1") == "1"


def read(conn=None):
    if conn is None:
        with store.engine.connect() as db:
            return read(db)
    row = conn.execute(select(settings).where(settings.c.id == 1)).first()
    return (Policy(**row.config), row.revision) if row else (Policy(), 0)


def write(policy, revision):
    with store.engine.begin() as db:
        if not revision:
            db.execute(
                insert(settings).values(id=1, revision=1, config=policy.model_dump())
            )
        elif (
            db.execute(
                update(settings)
                .where(settings.c.id == 1, settings.c.revision == revision)
                .values(config=policy.model_dump(), revision=revision + 1)
            ).rowcount
            != 1
        ):
            raise store.ChangedSnapshot("维护参数已由其他管理员更新")
