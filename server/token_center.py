"""Session-only controls. Read, strategy and run credentials retain disjoint scopes."""

import hashlib
import secrets
from time import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import Column, Integer, String, Table, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from . import store
from .analytics import Input

router = APIRouter(prefix="/api/local/v1/tokens")
usage = Table(
    "research_token_activity",
    store.schema,
    Column("digest", String, primary_key=True),
    Column("owner", String, nullable=False, index=True),
    Column("last", Integer, nullable=False),
)


def touch(owner, digest):
    with store.engine.begin() as db:
        now = int(time())
        statement = (pg_insert if db.dialect.name == "postgresql" else sqlite_insert)(
            usage
        )
        db.execute(
            statement.values(
                digest=digest, owner=owner, last=now
            ).on_conflict_do_update(
                index_elements=["digest"], set_={"last": now}, where=usage.c.last < now
            )
        )


@router.get("/overview")
def overview(request: Request):
    from . import local_strategy as local
    from . import research_api

    uid = request.state.user
    rows = []
    with store.engine.connect() as db:
        for table, key in (
            (research_api.tokens, "token_hash"),
            (local.tokens, "digest"),
        ):
            query = (
                select(table, usage.c.last)
                .outerjoin(usage, usage.c.digest == table.c[key])
                .where(table.c.owner == uid)
            )
            for t in db.execute(query).mappings():
                rows.append(
                    {
                        "id": str(t["id"]),
                        "label": t["label"],
                        "expires": t["expires"],
                        "last": t["last"],
                        "kind": "hc"
                        if key == "token_hash"
                        else "hca"
                        if t["run"]
                        else "hcs",
                        "run": t.get("run"),
                        "scopes": t.get("scopes", []),
                    }
                )
    return sorted(rows, key=lambda t: -t["expires"])


class Rotate(Input):
    kind: Literal["hc", "hcs", "hca"]
    id: str


@router.post("/rotate")
def rotate(body: Rotate, request: Request):
    from . import local_live, research_api, studio
    from . import local_strategy as local

    uid = request.state.user
    research = body.kind == "hc"
    table = research_api.tokens if research else local.tokens
    field = "token_hash" if research else "digest"
    ident = body.id
    if research:
        if (
            not ident.isascii()
            or not ident.isdigit()
            or len(ident) > 10
            or int(ident) > 2147483647
        ):
            raise HTTPException(422, "无效令牌")
        ident = int(ident)
    with studio.mutations, store.engine.begin() as db:
        match = (
            (table.c.owner == uid)
            & (table.c.id == ident)
            & (table.c.expires > int(time()))
        )
        row = (
            db.execute(select(table).where(match).with_for_update()).mappings().first()
        )
        if not row or bool(row.get("run")) != (body.kind == "hca"):
            raise HTTPException(404, "令牌已过期或不存在")
        if not research:
            studio.require(db, uid, "local")
            if row["run"]:
                local_live.agent_access(db, uid, row["run"])
        token = body.kind + "_" + secrets.token_urlsafe(32)
        digest = hashlib.sha256(token.encode()).hexdigest()
        db.execute(update(table).where(match).values(**{field: digest}))
        db.execute(usage.delete().where(usage.c.digest == row[field]))
        return {"token": token}
