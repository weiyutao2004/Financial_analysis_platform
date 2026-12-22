"""User-owned immutable strategy revisions, job queue and expiring capabilities."""

import asyncio
import logging
from threading import Lock
from time import time
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, StringConstraints, ValidationError
from sqlalchemy import JSON, Column, Integer, String, Table, func, select, update

from . import accounts, store
from . import research_api as research
from . import strategy_runner as runner
from .analytics import Input
from .strategy_runner import digest

router = APIRouter(prefix="/api")
log = logging.getLogger(__name__)
mutations = Lock()
grants = Table(
    "strategy_grants",
    store.schema,
    Column("owner", String, primary_key=True),
    Column("settings", JSON, nullable=False),
)
drafts = Table(
    "strategy_drafts",
    store.schema,
    Column("owner", String, primary_key=True),
    Column("project", String, primary_key=True),
    Column("revision", Integer, nullable=False),
    Column("updated", String, nullable=False),
    Column("plan", JSON, nullable=False),
)
versions = Table(
    "strategy_versions",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("created", String, nullable=False),
    Column("status", String, index=True, nullable=False),
    Column("plan", JSON, nullable=False),
    Column("calendar", JSON, nullable=False),
    Column("report", JSON, nullable=False),
    Column("error", String, nullable=False),
)
ACTIVE = ("queued", "running", "locked", "testing")


class Rights(Input):
    local: bool = False
    python: bool = False
    observe: bool = False
    auto: bool = False
    expires: int = Field(default=0, ge=0, le=4102444800)
    daily: int = Field(default=12, ge=1, le=100)
    slots: int = Field(default=2, ge=1, le=20)


class Grant(Input):
    login: str
    created: str
    rights: Rights


def rights(db, uid):
    value = db.scalar(select(grants.c.settings).where(grants.c.owner == uid))
    if not value:
        role = db.scalar(
            select(accounts.users.c.role).where(accounts.users.c.uid == uid)
        )
        if role == "both" and not accounts.PUBLIC:
            return Rights(local=True, python=True, observe=True, auto=True)
        if role in ("admin", "both"):
            return Rights(python=True)
    return Rights.model_validate(value or {})


def require(db, uid, *flags):
    cfg = rights(db, uid)
    if (
        not all(getattr(cfg, k) for k in flags)
        or (cfg.expires and cfg.expires <= time())
        or db.scalar(select(store.pauses.c.owner).where(store.pauses.c.owner == uid))
    ):
        raise HTTPException(403, "无此权限、已过期或账户暂停")
    if "python" in flags and not runner.available():
        raise HTTPException(503, "Python 隔离环境未启用")
    return cfg


@router.get("/studio/access")
def access(request: Request):
    with store.engine.connect() as db:
        return {
            **rights(db, request.state.user).model_dump(),
            "runtime": runner.available(),
        }


@router.get("/admin/strategy")
def permissions():
    with store.engine.connect() as db:
        return {
            "runtime": runner.available(),
            "members": [
                {
                    "login": u.login,
                    "created": u.created,
                    "rights": rights(db, u.uid),
                    "active": db.scalar(
                        select(func.count())
                        .select_from(versions)
                        .where(versions.c.owner == u.uid, versions.c.status.in_(ACTIVE))
                    ),
                }
                for u in db.execute(
                    select(
                        accounts.users.c.uid,
                        accounts.users.c.login,
                        accounts.users.c.created,
                    )
                    .where(accounts.users.c.role == "user")
                    .order_by(accounts.users.c.login)
                )
            ],
        }


def suspend(db, uid):
    from .automation import deployments

    db.execute(
        update(versions)
        .where(versions.c.owner == uid, versions.c.status.in_(ACTIVE))
        .values(status="cancelled")
    )
    db.execute(
        update(deployments)
        .where(deployments.c.owner == uid)
        .values(
            active=False,
            message="授权变更，需本人重新启用",
            revision=deployments.c.revision + 1,
        )
    )


@router.post("/admin/strategy")
def authorize(body: Grant, request: Request):
    with mutations, store.engine.begin() as db:
        uid = db.scalar(
            select(accounts.users.c.uid).where(
                accounts.users.c.login == body.login,
                accounts.users.c.role == "user",
                accounts.users.c.created == body.created,
            )
        )
        if not uid:
            raise HTTPException(404, "普通账户不存在")
        suspend(db, uid)
        db.execute(grants.delete().where(grants.c.owner == uid))
        db.execute(grants.insert().values(owner=uid, settings=body.rights.model_dump()))
        accounts.event(db, "strategy-grant", request.state.user, uid)
    return {"ok": True}


def find(db, uid, ident):
    row = db.execute(
        select(versions).where(versions.c.id == ident, versions.c.owner == uid)
    ).first()
    if not row:
        raise HTTPException(404, "策略版本不存在")
    return row


class Draft(runner.Plan):
    project: str = Field(pattern=r"^[a-zA-Z0-9_-]{10,64}$")
    source: Annotated[str, StringConstraints(strip_whitespace=False, max_length=32768)]


@router.get("/studio/drafts")
def my_drafts(request: Request):
    with store.engine.connect() as db:
        return [
            {"revision": r.revision, "updated": r.updated, "plan": r.plan}
            for r in db.execute(
                select(drafts)
                .where(drafts.c.owner == request.state.user)
                .order_by(drafts.c.updated.desc())
            )
        ]


@router.put("/studio/drafts")
def autosave(body: Draft, revision: int, request: Request):
    uid = request.state.user
    with mutations, store.engine.begin() as db:
        owned = drafts.c.owner == uid
        key = owned & (drafts.c.project == body.project)
        previous = db.scalar(select(drafts.c.revision).where(key))
        if revision != (previous or 0):
            raise HTTPException(409, "草稿在其他窗口已更改，请另存为新策略")
        values = {
            "plan": body.model_dump(mode="json"),
            "updated": accounts.now(),
            "revision": revision + 1,
        }
        if previous:
            db.execute(update(drafts).where(key).values(**values))
        else:
            if db.scalar(select(func.count()).select_from(drafts).where(owned)) >= 100:
                raise HTTPException(429, "草稿已达上限，请先删除无用草稿")
            db.execute(
                drafts.insert().values(owner=uid, project=body.project, **values)
            )
        return {"revision": revision + 1}


@router.delete("/studio/drafts/{project}")
def discard(project: str, revision: int, request: Request):
    with mutations, store.engine.begin() as db:
        result = db.execute(
            drafts.delete().where(
                drafts.c.owner == request.state.user,
                drafts.c.project == project,
                drafts.c.revision == revision,
            )
        )
        if not result.rowcount:
            raise HTTPException(409, "草稿不存在或已更改")
    return {"ok": True}


@router.get("/studio")
def listing(request: Request):
    with store.engine.connect() as db:
        return [
            {
                "id": r.id,
                "name": r.plan["name"],
                "project": r.plan.get("project"),
                "status": r.status,
                "created": r.created,
                "symbol": r.plan["symbol"],
                "benchmark": r.plan["benchmark"],
                "end": r.plan["end"],
            }
            for r in db.execute(
                select(
                    versions.c.id,
                    versions.c.created,
                    versions.c.status,
                    versions.c.plan,
                )
                .where(versions.c.owner == request.state.user)
                .order_by(versions.c.id.desc())
                .limit(1000)
            )
        ]


@router.get("/studio/{ident}")
def detail(ident: int, request: Request):
    with store.engine.connect() as db:
        r = find(db, request.state.user, ident)
        return {
            "id": r.id,
            "status": r.status,
            "created": r.created,
            "plan": r.plan,
            "hash": digest(r.plan),
            "report": r.report,
            "error": r.error,
        }


def quota(db, uid):
    policy = require(db, uid, "python")
    count = select(func.count()).select_from(versions).where(versions.c.owner == uid)
    if db.scalar(count.where(versions.c.status.in_(ACTIVE))):
        raise HTTPException(409, "已有策略在运行")
    if (
        db.scalar(
            count.where(
                versions.c.created >= accounts.now()[:10], versions.c.status != "saved"
            )
        )
        >= policy.daily
    ):
        raise HTTPException(429, "今日运行额度已用完")


@router.post("/studio")
def save(body: runner.Plan, request: Request, run: bool = False):
    if not body.source.strip():
        raise HTTPException(422, "请先填写策略代码")
    uid = request.state.user
    with store.engine.connect() as db:
        if run:
            quota(db, uid)
        if (
            db.scalar(
                select(func.count())
                .select_from(versions)
                .where(versions.c.owner == uid)
            )
            >= 1000
        ):
            raise HTTPException(429, "策略版本数量已达上限")
    p = research.load_panel(body)
    if not p.days or str(body.trainFrom) < p.days[0] or str(body.end) > p.days[-1]:
        raise HTTPException(422, "所选日期超过两只 ETF 的共同覆盖范围")
    if len(p.days) > 6000:
        raise HTTPException(422, "数据范围过长")
    with mutations, store.engine.begin() as db:
        if run:
            quota(db, uid)
        ident = db.execute(
            versions.insert().values(
                owner=uid,
                created=accounts.now(),
                status="queued" if run else "saved",
                plan=body.model_dump(mode="json"),
                calendar=p.days,
                report={},
                error="",
            )
        ).inserted_primary_key[0]
    return {"id": ident}


@router.post("/studio/{ident}/{op}")
def change(ident: int, op: str, request: Request):
    uid = request.state.user
    with mutations, store.engine.begin() as db:
        row = find(db, uid, ident)
        data = {}
        if op == "cancel" and row.status in ACTIVE:
            data.update(status="cancelled")
        else:
            raise HTTPException(409, "任务状态已改变")
        if (
            db.execute(
                update(versions)
                .where(
                    versions.c.id == ident,
                    versions.c.owner == uid,
                    versions.c.status == row.status,
                )
                .values(**data)
            ).rowcount
            != 1
        ):
            raise HTTPException(409, "请刷新")
    return {"ok": True}


def process():
    with store.engine.begin() as db:
        row = db.execute(
            select(versions)
            .where(versions.c.status.in_(("queued", "locked")))
            .order_by(versions.c.id)
            .limit(1)
        ).first()
        if not row:
            return False
        cond = (versions.c.id == row.id) & (versions.c.owner == row.owner)
        state = "testing" if row.status == "locked" else "running"
        if (
            db.execute(
                update(versions)
                .where(cond, versions.c.status == row.status)
                .values(status=state)
            ).rowcount
            != 1
        ):
            return False

    def check():
        with store.engine.connect() as db:
            require(db, row.owner, "python")
            if db.scalar(select(versions.c.status).where(cond)) != state:
                raise ValueError("已取消")

    error = ""
    report = row.report
    status = "failed"
    try:
        check()
        plan = runner.Plan.model_validate(row.plan)
        # Legacy in-flight tests may already have a fitted model. New jobs run
        # all segments with one fit, separate guests and separate cash ledgers.
        if state != "testing":
            report["validation"] = runner.run(plan, row.calendar, check)
        check()
        fitted = report["validation"]
        report["test"] = runner.run(plan, row.calendar, check, fitted)
        check()
        try:
            report["train"] = runner.run(
                plan, row.calendar, check, fitted, in_sample=True
            )
        except (ValueError, ArithmeticError) as exc:
            # Missing bars in training history may preclude a tradable NAV even
            # when enough valid supervised samples exist for the fitted model.
            report["trainWarning"] = str(exc)[:200]
        check()
        with store.engine.connect() as db:
            report["overlap"] = sum(
                1
                for other in db.scalars(
                    select(versions.c.plan).where(
                        versions.c.owner == row.owner,
                        versions.c.id != row.id,
                        versions.c.status == "complete",
                    )
                )
                if other["symbol"] == row.plan["symbol"]
                and other["testFrom"] <= row.plan["end"]
                and other["end"] >= row.plan["testFrom"]
            )
        status = "complete"
    except HTTPException as e:
        error = str(e.detail)
    except ValidationError:
        error = "检查 FEATURES、HORIZON、EVERY、TARGET 的格式及因子滞后"
    except (ValueError, ArithmeticError) as e:
        error = str(e)[:320].replace("\x00", "").encode("utf8", "replace").decode()
    except Exception:  # noqa: BLE001 - isolate failures of individual jobs
        error = "策略执行失败，请检查输入、输出及沙箱资源限制"
    with store.engine.begin() as db:
        db.execute(
            update(versions)
            .where(cond, versions.c.status == state)
            .values(status=status, report=report, error=error)
        )
    return True


def recover():
    with store.engine.begin() as db:
        for source, dest in [("running", "queued"), ("testing", "locked")]:
            db.execute(
                update(versions).where(versions.c.status == source).values(status=dest)
            )


class Worker:
    def start(self):
        from .automation import sweep

        recover()
        self.done = asyncio.Event()
        self.tasks = [
            asyncio.create_task(self.loop(f, secs))
            for f, secs in ((process, 2), (sweep, 60))
        ]

    async def loop(self, fn, secs):
        while not self.done.is_set():
            try:
                if await asyncio.to_thread(fn):
                    continue
            except Exception:
                log.exception("Strategy scheduler retry")
            try:
                await asyncio.wait_for(self.done.wait(), timeout=secs)
            except TimeoutError:
                pass

    async def stop(self):
        self.done.set()
        await asyncio.gather(*self.tasks)
