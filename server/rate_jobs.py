"""Resumable rate-only work, isolated from the daily trading and FX cursors."""

import asyncio
import logging
import os
import threading
from datetime import UTC, date, datetime
from time import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from sqlalchemy import JSON, Column, String, Table, insert, select, update
from sqlalchemy.exc import IntegrityError

from . import rate_config, rate_data, store
from .admin import refresh_lock
from .analytics import Input
from .rate_config import Policy

router = APIRouter(prefix="/api/admin/rates")
jobs = Table(
    "rate_jobs",
    store.schema,
    Column("key", String, primary_key=True),
    Column("status", JSON, nullable=False),
    Column("stage", JSON),
)
META = "_run"


def now():
    return int(time())


def records():
    with store.engine.connect() as db:
        return dict(db.execute(select(jobs.c.key, jobs.c.status)).all())


def put(db, key, status, stage=None):
    values = {"status": status, "stage": stage}
    if not db.execute(update(jobs).where(jobs.c.key == key).values(**values)).rowcount:
        db.execute(insert(jobs).values(key=key, **values))


def save(status):
    with store.engine.begin() as db:
        put(db, META, status)


def assess(k, report, rows, policy, today):
    if not rows:
        return "不可用" if report.get("error") else "尚未首次同步"
    if report.get("error"):
        return "缓存"
    try:
        if (
            not report.get("count")
            or report["count"] != len(rows)
            or max(rows) != report.get("last")
        ):
            return "待核对"
        age = (today - date.fromisoformat(report["last"])).days
    except (KeyError, TypeError, ValueError):
        return "待核对"
    if age < 0 or report.get("conflicts") or report.get("missingYears"):
        return "待核对"
    if age > policy.limit(k):
        return "已过期"
    return "格式通过"


def retry_at(policy, attempt, failures):
    if not failures or not attempt:
        return None
    delay = (policy.first, policy.second, policy.cooldown)[min(2, failures - 1)]
    return attempt + 60 * delay


def describe(m, policy, status, today):
    """Index by the supported catalog, even if the snapshot predates a series."""
    panel = (m or {}).get("rates") or {}
    values = panel.get("series") or {}
    reports = panel.get("reports") or {}
    result = {}
    ice = policy.ice_enabled()
    for k, s in rate_data.catalog(True).items():
        disabled = k.startswith("BAML") and not ice
        r = {} if disabled else reports.get(k, {})
        st = {} if disabled else status.get(k, {})
        rows = {} if disabled else values.get(k, {})
        # A failed refresh cannot replace valid observations in the immutable snapshot.
        if st.get("snapshot") != (m or {}).get("id", 0) and st.get("parent") != (
            m or {}
        ).get("id", 0):
            st = {}
        r = {
            "name": s.name,
            "unit": s.unit,
            "group": s.group,
            "label": s.label,
            "url": s.urls[0].replace("{year}", str(today.year)),
            "source": "未取得",
            "first": None,
            "last": None,
            "count": 0,
            "gaps": 0,
            **r,
        }
        if st.get("report"):
            r.update(st["report"])
        state = "未启用" if disabled else assess(k, r, rows, policy, today)
        r.update(
            state=state,
            limit=policy.limit(k),
            attempt=st.get("attempt"),
            success=st.get("success"),
            retry=retry_at(policy, st.get("attempt"), st.get("failures"))
            if state != "格式通过"
            else None,
            failures=st.get("failures", 0),
        )
        result[k] = r
    return result


def needs_backfill(m, policy):
    if (
        not m
        or m.get("schema_version", 0) < store.SNAPSHOT_SCHEMA_VERSION
        or m.get("modules", {}).get("rates", 0) < store.MODULE_VERSIONS["rates"]
    ):
        return True
    panel = m.get("rates") or {}
    if policy.ice_enabled() and not panel.get("ice"):
        return True
    return any(
        k not in panel.get("reports", {}) or k not in panel.get("series", {})
        for k in rate_data.catalog(policy.ice_enabled())
    )


def select_keys(reports, mode, stamp):
    keys = []
    for k, r in reports.items():
        state = r["state"]
        if state == "未启用":
            continue
        broken = state in ("不可用", "缓存", "待核对")
        missing = broken or state in ("尚未首次同步", "已过期")
        if mode == "failed":
            use = broken
        elif mode == "fill":
            use = missing or r.get("gaps")
        elif mode == "week":
            use = k.startswith("TIPS") or r.get("gaps")
        else:
            use = missing and (not r.get("retry") or r["retry"] <= stamp)
        if use:
            keys.append(k)
    return keys


def collect(parent, policy, keys, mode, today, stop=None):
    """Checkpoint completed series under a parent ID, then assemble a single publication."""
    base = parent.get("id", 0)
    before = parent.get("rates") or {}
    old = {
        "series": dict(before.get("series") or {}),
        "reports": dict(before.get("reports") or {}),
    }
    status = records()
    run = status.get(META, {})
    active = run.get("running") and run.get("base") == base
    keys = list(dict.fromkeys(keys))
    completed = []
    if active:
        with store.engine.connect() as db:
            for k, stage in db.execute(
                select(jobs.c.key, jobs.c.stage).where(jobs.c.key.in_(keys))
            ):
                if stage and stage["base"] == base and stage["start"] == run["start"]:
                    old["series"][k] = stage["rows"]
                    old["reports"][k] = stage["report"]
                    completed.append(k)
    start = run["start"] if active else now()
    run.update(
        mode=mode,
        base=base,
        start=start,
        keys=keys,
        completed=completed,
        ok=sum(not status[k].get("failures") for k in completed),
        running=True,
        error="",
        queued=None,
    )
    save(run)

    def checkpoint(k, rows, r):
        stamp = now()
        previous = status.get(k, {})
        state = assess(k, r, rows, policy, today)
        fails = 0 if state == "格式通过" else previous.get("failures", 0) + 1
        st = {
            "parent": base,
            "attempt": stamp,
            "success": previous.get("success") if r["error"] else stamp,
            "failures": fails,
            "report": {
                name: r.get(name)
                for name in (
                    "error",
                    "fallback",
                    "conflicts",
                    "checked",
                    "missingYears",
                )
            },
        }
        completed.append(k)
        run["ok"] += int(not fails)
        with store.engine.begin() as db:
            put(db, k, st, {"base": base, "start": start, "rows": rows, "report": r})
            put(db, META, run)

    result = rate_data.refresh(
        old,
        today,
        store.root / "data" / "rates",
        policy=policy,
        keys=set(keys) - set(completed),
        progress=checkpoint,
        stop=stop,
        review=mode == "week",
    )
    return result


def finish(snapshot, error=""):
    state = records()
    run = state.get(META, {})
    if not run.get("running"):
        return
    run.update(running=False, ended=now(), snapshot=snapshot, error=error)
    with store.engine.begin() as db:
        for k, st in state.items():
            if k == META:
                continue
            if st.get("parent") == run["base"] or st.get("snapshot") == run["base"]:
                st["snapshot"] = snapshot
                put(db, k, st)
        put(db, META, run)


def queue(mode, key=None):
    state = records().get(META, {})
    if state.get("queued") or state.get("running"):
        raise HTTPException(409, "已有补全任务，稍后查看进度")
    save({**state, "queued": {"mode": mode, "key": key}})


def daily(parent, today):
    policy, _ = rate_config.read()
    return collect(
        parent, policy, rate_data.catalog(policy.ice_enabled()), "daily", today
    )


def revision_token():
    # Invalidate the dashboard even when retries only change the health report.
    with store.engine.connect() as db:
        policy, revision = rate_config.read(db)
        run = db.scalar(select(jobs.c.status).where(jobs.c.key == META)) or {}
    return f"{revision}-{int(policy.ice_enabled())}-{run.get('start', 0)}-{run.get('ended', 0)}-{int(bool(run.get('running')))}"


def project(m, current=True):
    policy, _ = rate_config.read()
    today = datetime.now(UTC).date() if current else date.fromisoformat(m["asof"][:10])
    state = records() if current else {}
    reports = describe(m, policy, state, today)
    run = state.get(META, {})
    active = (
        set(run.get("keys", [])) - set(run.get("completed", []))
        if run.get("running")
        else set()
    )
    if not policy.repair:
        for report in reports.values():
            report["retry"] = None
    for k in active & reports.keys():
        if reports[k]["state"] != "未启用":
            reports[k]["updating"] = True
    return {
        "ice": policy.ice_enabled(),
        "series": (m.get("rates") or {}).get("series", {}),
        "reports": reports,
    }


class Worker:
    def __init__(self):
        self.startup = True
        self.wake = asyncio.Event()
        self.closing = threading.Event()
        self.task = None

    def start(self):
        self.task = asyncio.create_task(self.loop())

    async def stop(self):
        self.closing.set()
        self.wake.set()
        if self.task:
            await self.task

    async def loop(self):
        while not self.closing.is_set():
            self.wake.clear()
            try:
                delay = await asyncio.to_thread(self.tick)
            except Exception:
                logging.getLogger(__name__).exception("Rate maintenance failed")
                delay = 60
            if self.closing.is_set():
                return
            try:
                await asyncio.wait_for(self.wake.wait(), delay)
            except TimeoutError:
                pass

    def tick(self):
        if not refresh_lock.acquire(False):
            return 5
        try:
            return self.work()
        finally:
            refresh_lock.release()

    def work(self):
        from .sync import SourcesUnavailable, sync

        policy, _ = rate_config.read()
        state = records()
        run = state.get(META, {})
        stamp = now()
        today = datetime.fromtimestamp(stamp, UTC).date()
        parent = store.market() or {}
        base = parent.get("id", 0)
        queued = run.get("queued")
        resume = run.get("running") and run.get("base") == base
        if run.get("running") and not resume:
            # A commit survived a crash before its completion marker.
            finish(base)
            return 2
        if not parent:
            if not (
                queued
                or resume
                or (policy.backfill and stamp >= run.get("initialRetry", 0))
            ):
                return 30
            try:
                sync()
            except SourcesUnavailable as exc:
                save(
                    {
                        **records().get(META, {}),
                        "error": str(exc),
                        "initialRetry": stamp + policy.first * 60,
                        "running": False,
                        "queued": None,
                    }
                )
            return 30
        reports = describe(parent, policy, state, today)
        mode = "auto"
        enabled_keys = {k for k, r in reports.items() if r["state"] != "未启用"}
        upgrade = needs_backfill(parent, policy)
        if resume:
            mode = run["mode"]
            keys = [k for k in run["keys"] if k in enabled_keys]
            if mode == "daily":
                # Interrupted full publication is recovered by the daily cursor.
                # Its rate checkpoints can already be used for a ledger-free repair.
                mode = "fill"
        elif queued:
            mode = queued["mode"]
            keys = (
                [queued["key"]]
                if queued.get("key") in enabled_keys
                else select_keys(reports, mode, stamp)
            )
        else:
            if self.startup and policy.backfill:
                mode = "startup"
                keys = select_keys(reports, mode, stamp)
            elif policy.repair:
                keys = select_keys(reports, mode, stamp)
                if not policy.backfill:
                    keys = [
                        k
                        for k in keys
                        if reports[k]["attempt"]
                        or reports[k]["state"] != "尚未首次同步"
                    ]
            else:
                keys = []
            if (
                not keys
                and policy.weekly
                and policy.repair
                and stamp - run.get("reviewed", stamp) >= 7 * 86400
            ):
                mode = "week"
                keys = select_keys(reports, mode, stamp)
            if mode == "week" or "reviewed" not in run:
                run["reviewed"] = stamp
                save(run)
        self.startup = False
        if not keys and not (
            upgrade
            and policy.backfill
            and any((parent.get("rates") or {}).get("series", {}).values())
            and not any(r["retry"] for r in reports.values())
        ):
            if queued or resume:
                save(
                    {
                        **run,
                        "queued": None,
                        "running": False,
                        "mode": mode,
                        "start": stamp,
                        "ended": stamp,
                        "keys": [],
                        "completed": [],
                        "ok": 0,
                        "error": "",
                    }
                )
            return 30
        try:
            panel = collect(parent, policy, keys, mode, today, self.closing)
            updated = parent
            if not keys or any(
                panel["series"].get(k) and not panel["reports"][k].get("error")
                for k in keys
            ):
                updated = store.publish_rates(
                    parent, panel, kind="backfill" if upgrade else "repair"
                )
            finish(updated["id"])
        except store.ChangedSnapshot:
            finish(base, "快照已更新，重新检查")
            self.startup = True
            return 2
        return 30


class Change(Input):
    revision: int = Field(ge=0, strict=True)
    config: Policy
    confirmed: bool = False


class Action(Input):
    mode: Literal["fill", "failed", "check", "one"]
    key: str | None = Field(None, max_length=64)


def status():
    policy, revision = rate_config.read()
    state = records()
    m = store.market() or {}
    reports = describe(m, policy, state, datetime.now(UTC).date())
    return {
        "config": policy.model_dump(),
        "defaults": Policy().model_dump(),
        "revision": revision,
        "ice": policy.ice_enabled(),
        "iceDefault": rate_config.ice_default(),
        "iceLocked": os.getenv("BOND_ICE_ENABLED") == "0",
        "snapshot": m.get("id"),
        "needsBackfill": needs_backfill(m, policy),
        "run": state.get(META, {}),
        "reports": reports,
    }


@router.get("")
def report():
    return status()


@router.put("")
def change(body: Change, request: Request):
    if not refresh_lock.acquire(False):
        raise HTTPException(409, "正在采集，请完成后再修改")
    try:
        prior, version = rate_config.read()
        if version != body.revision:
            raise HTTPException(409, "参数已变更，请重新读取")
        if body.config.startYear > datetime.now(UTC).year:
            raise HTTPException(422, "起始年不能晚于当前年份")
        if body.config.ice is True and not body.config.ice_enabled():
            raise HTTPException(422, "服务器环境已禁用 ICE")
        enabling = not prior.ice_enabled() and body.config.ice_enabled()
        if enabling and not body.confirmed:
            raise HTTPException(422, "请先确认已取得相应 ICE 使用授权")
        try:
            rate_config.write(body.config, body.revision)
        except (IntegrityError, store.ChangedSnapshot):
            raise HTTPException(409, "设置已变更，请重新读取") from None
        worker = request.app.state.rate_worker
        worker.startup = True
        worker.wake.set()
        return status()
    finally:
        refresh_lock.release()


@router.post("/run")
def run(body: Action, request: Request):
    if body.mode == "check":
        return status()
    if not refresh_lock.acquire(False):
        raise HTTPException(409, "正在同步，请稍后查看进度")
    try:
        policy, _ = rate_config.read()
        if (
            body.mode == "one"
            and body.key not in rate_data.catalog(policy.ice_enabled())
        ) or (body.mode != "one" and body.key):
            raise HTTPException(422, "请选择已启用的序列")
        queue(body.mode, body.key)
        request.app.state.rate_worker.wake.set()
        return status()
    finally:
        refresh_lock.release()
