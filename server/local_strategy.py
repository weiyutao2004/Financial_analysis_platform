"""Owner-scoped local reports. Web Studio jobs never share these identifiers."""

import hashlib
import re
import secrets
from datetime import date
from threading import BoundedSemaphore
from time import time
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, StringConstraints, model_validator
from sqlalchemy import (
    JSON,
    Column,
    Integer,
    String,
    Table,
    UniqueConstraint,
    func,
    select,
    update,
)

from hengchuan_core import ENGINE_VERSION, REPORT_VERSION, SDK_VERSION, STRATEGY_API
from hengchuan_core.parity import PARTS, Replay, compare
from hengchuan_core.snapshot import thaw

from . import accounts, etf, research_packets, store, studio
from . import strategy_runner as runner
from .analytics import Input
from .etf_research import Selection

PREFIX = "/api/local/v1"
router = APIRouter(prefix=PREFIX)
Hash = Annotated[str, Field(pattern="^[a-f0-9]{64}$")]
Key = Annotated[str, Field(pattern="^[A-Za-z0-9_-]{8,100}$")]

tokens = Table(
    "local_strategy_tokens",
    store.schema,
    Column("id", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("label", String, nullable=False),
    Column("digest", String, unique=True, nullable=False),
    Column("expires", Integer, nullable=False),
    Column("scopes", JSON, nullable=False),
    Column("run", String),
)
projects = Table(
    "local_strategy_projects",
    store.schema,
    Column("id", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("name", String, nullable=False),
    UniqueConstraint("owner", "name"),
)
versions = Table(
    "local_strategy_versions",
    store.schema,
    Column("id", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("project", String, nullable=False),
    Column("number", Integer, nullable=False),
    Column("created", String, nullable=False),
    Column("manifest", JSON, nullable=False),
    Column("digest", String, nullable=False),
    Column("frozen", String),
    Column("spec", JSON),
    UniqueConstraint("project", "number"),
)
reports = Table(
    "local_backtests",
    store.schema,
    Column("version", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("original", JSON, nullable=False),
)
checks = Table(
    "local_engine_checks",
    store.schema,
    Column("version", String, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("checked", String, nullable=False),
    Column("result", JSON, nullable=False),
    Column("report", JSON, nullable=False),
)
requests = Table(
    "local_strategy_requests",
    store.schema,
    Column("owner", String, primary_key=True),
    Column("key", String, primary_key=True),
    Column("digest", String, nullable=False),
    Column("response", JSON, nullable=False),
)


def identifier():
    return secrets.token_hex(16)


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def token_auth(request):
    """Authorize the local API only. Never fall back to a cookie on bad bearer."""
    h = request.headers.get("authorization", "")
    if not h.startswith(("Bearer hcs_", "Bearer hca_")):
        return None
    path = request.scope["path"].rstrip("/")
    if not path.startswith(PREFIX + "/") or path.startswith(PREFIX + "/tokens"):
        return 403, "令牌无此权限"
    with store.engine.connect() as db:
        t = db.execute(
            select(tokens)
            .join(accounts.users, accounts.users.c.uid == tokens.c.owner)
            .where(
                tokens.c.digest == sha(h[7:]),
                tokens.c.expires > time(),
                accounts.users.c.role.in_(("user", "both")),
                tokens.c.owner.not_in(select(store.pauses.c.owner)),
            )
        ).first()
    if not t:
        return 401, "令牌无效或已过期"
    key = path[len(PREFIX) :]
    if t.run:
        parent = f"/runs/{t.run}"
        if (request.method, key) not in {
            ("GET", parent + "/task"),
            ("POST", parent + "/signals"),
        }:
            return 403, "Agent 令牌仅可操作绑定的实测"
    else:
        if key.endswith(("/task", "/signals")):
            return 403, "请使用绑定的 Agent 令牌"
        needed = (
            "read"
            if request.method == "GET"
            else (
                "freeze"
                if key.endswith("/freeze")
                else "upload"
                if key == "/versions"
                else "deploy"
            )
        )
        if key.endswith("/verify") and request.method == "POST":
            if "read" not in t.scopes:
                return 403, "复核需读取与上传权限"
            needed = "upload"
        if needed not in t.scopes:
            return 403, "缺少策略令牌权限"
    from .token_center import touch

    touch(t.owner, t.digest)
    request.state.user = t.owner
    request.state.model_scope = t.owner
    request.state.server_ai = False
    request.state.agent = t.run
    return True


class Issue(Input):
    label: str = Field(min_length=1, max_length=60)
    days: int = Field(30, ge=1, le=365)
    scopes: list[Literal["read", "upload", "freeze", "deploy"]] = Field(
        default_factory=list, max_length=4
    )
    run: Key | None = None


@router.get("/tokens")
def keys(request: Request):
    with store.engine.connect() as db:
        return [
            dict(t)
            for t in db.execute(
                select(
                    tokens.c.id,
                    tokens.c.label,
                    tokens.c.expires,
                    tokens.c.scopes,
                    tokens.c.run,
                ).where(tokens.c.owner == request.state.user)
            ).mappings()
        ]


@router.post("/tokens")
def issue(body: Issue, request: Request):
    uid = request.state.user
    key = ("hca_" if body.run else "hcs_") + secrets.token_urlsafe(32)
    with studio.mutations, store.engine.begin() as db:
        studio.require(db, uid, "local")
        if body.run:
            from .local_live import agent_access

            agent_access(db, uid, body.run)
        if bool(body.run) == bool(body.scopes):
            raise HTTPException(422, "请选择授权范围或绑定实测")
        db.execute(
            tokens.delete().where(tokens.c.owner == uid, tokens.c.expires <= time())
        )
        if (
            db.scalar(
                select(func.count()).select_from(tokens).where(tokens.c.owner == uid)
            )
            >= 24
        ):
            raise HTTPException(429, "请撤销不用的令牌")
        db.execute(
            tokens.insert().values(
                id=identifier(),
                owner=uid,
                label=body.label,
                digest=sha(key),
                expires=int(time()) + body.days * 86400,
                scopes=body.scopes,
                run=body.run,
            )
        )
    return {"token": key}


@router.delete("/tokens/{ident}")
def revoke(ident: str, request: Request):
    with store.engine.begin() as db:
        db.execute(
            tokens.delete().where(
                tokens.c.id == ident, tokens.c.owner == request.state.user
            )
        )
    return {"ok": True}


class Costs(Input):
    commission: float = Field(ge=0, le=100)
    minimum: float = Field(ge=0, le=100)
    slippage: float = Field(ge=0, le=200)
    spreadCost: float = Field(ge=0, le=200)
    participation: float = Field(gt=0, le=100)
    lot: int = Field(ge=1, le=10000)


class Manifest(Selection):
    packet: Hash | None = None
    project: str = Field(min_length=1, max_length=80)
    mode: Literal["A", "B"]
    symbol: str
    benchmark: str
    start: date
    end: date
    capital: float = Field(ge=1000, le=1e10)
    costs: Costs
    parameters: dict
    model: dict
    code_sha256: Hash
    source: (
        Annotated[
            str,
            StringConstraints(strip_whitespace=False, min_length=1, max_length=32768),
        ]
        | None
    ) = None
    every: int = Field(ge=1, le=250)

    @model_validator(mode="after")
    def valid(self):
        if (
            self.start > self.end
            or not {self.symbol, self.benchmark} <= self.versions.keys()
        ):
            raise ValueError("回测区间或证券范围错误")
        if self.mode == "B":
            model_hash = self.model.get("sha256")
            if (
                "source" in self.model_fields_set
                or not isinstance(model_hash, str)
                or not re.fullmatch("[a-f0-9]{64}", model_hash)
            ):
                raise ValueError("B 模式只传模型信息和指纹，禁止传源码")
            return self
        if (
            not self.source
            or self.symbol == self.benchmark
            or len(self.versions) != 2
            or sha(self.source) != self.code_sha256
        ):
            raise ValueError("A 模式须提供标的、基准和匹配的源码")
        return self


class Upload(Input):
    request_id: Key
    manifest: Manifest
    report: dict

    @model_validator(mode="after")
    def check(self):
        p = self.manifest
        runner.check_json(self.model_dump(mode="json"))
        if p.packet:
            try:
                official_plan(p, self.report)
                if p.mode == "B" and (
                    set(self.report) - {*PARTS, "trace", "provenance", "trainWarning"}
                    or set(p.model) != {"format", "sha256"}
                ):
                    raise ValueError("B 模式仅接受标准报告和模型摘要")
                for name in PARTS:
                    if name == "train" and name not in self.report:
                        if not self.report.get("trainWarning"):
                            raise ValueError("缺少训练报告")
                        continue
                    section = self.report[name]
                    self.section(section, p)
                    if p.mode == "A" and (
                        "model" not in section
                        or runner.digest(section["model"])
                        != self.report["provenance"]["model"]
                    ):
                        raise ValueError("分段报告模型与上传模型不一致")
                    if p.mode == "B" and ("model" in section or "logs" in section):
                        raise ValueError("B 模式不能包含模型或日志")
                    rows = self.report["trace"][name]
                    if not isinstance(rows, list) or [row["d"] for row in rows] != [
                        row["d"] for row in section["series"]
                    ]:
                        raise ValueError("逐日因子与净值日期不匹配")
                    spec = self.report["provenance"]["spec"]
                    if section.get("spec") != spec or any(
                        not isinstance(row.get("x"), list)
                        or len(row["x"]) != len(spec["features"])
                        or any(
                            x is not None and type(x) not in (int, float)
                            for x in row["x"]
                        )
                        for row in rows
                    ):
                        raise ValueError("逐日因子与策略声明不匹配")
            except (TypeError, KeyError, AttributeError, IndexError) as exc:
                raise ValueError("无效的官方 SDK 报告") from exc
        else:
            self.section(self.report, p)
        return self

    @staticmethod
    def section(r, p):
        if (
            not isinstance(r.get("stats"), dict)
            or not r["stats"]
            or not r.get("series")
        ):
            raise ValueError("请提供绩效指标和净值")
        for field in ("series", "orders", "signals"):
            if not isinstance(r.get(field), list):
                raise ValueError("报告必须包含净值、交易与信号数组")  # noqa: TRY004
            prev = ""
            for v in r[field]:
                d = v.get("d") if isinstance(v, dict) else None
                if (
                    not isinstance(d, str)
                    or str(date.fromisoformat(d)) != d
                    or not str(p.start) <= d <= str(p.end)
                    or d < prev
                ):
                    raise ValueError("报告日期无效或乱序")
                if field == "series" and (
                    prev == d or type(v.get("nav")) not in (int, float) or v["nav"] < 0
                ):
                    raise ValueError("净值无效或日期重复")
                if field == "orders":
                    if (
                        not isinstance(v.get("code"), str)
                        or v["code"] not in p.versions
                    ):
                        raise ValueError("成交证券不在策略范围内")
                    if v.get("signal") is not None and not isinstance(v["signal"], str):
                        raise ValueError("成交信号日格式有误")
                    if any(
                        v.get(k) is not None and type(v[k]) not in (int, float)
                        for k in ("qty", "open", "price", "fee", "impact")
                    ):
                        raise ValueError("成交数量、价格或费用格式有误")
                if field == "signals":
                    if "target" not in v:
                        raise ValueError("缺少目标权重")
                    runner.target(v["target"], p.versions)
                prev = d


def owned(db, uid, ident):
    row = db.execute(
        select(versions).where(versions.c.owner == uid, versions.c.id == ident)
    ).first()
    if not row:
        raise HTTPException(404, "本地策略版本不存在")
    return row


def receipt(db, uid, body, op, write):
    """Called under studio.mutations. Receipt and effects share one commit."""
    key = body.request_id
    digest = runner.digest([op, body.model_dump(mode="json")])
    old = db.execute(
        select(requests).where(requests.c.owner == uid, requests.c.key == key)
    ).first()
    if old:
        if old.digest != digest:
            raise HTTPException(409, "请求编号已用于其他内容")
        return old.response
    result = write()
    db.execute(
        requests.insert().values(owner=uid, key=key, digest=digest, response=result)
    )
    return result


@router.post("/versions")
def upload(body: Upload, request: Request):
    uid = request.state.user
    m = body.manifest

    def write():
        if m.packet:
            packet = research_packets.resolve(m, m.packet)
            research_packets.archive(db, packet)
        else:
            etf.inputs(m)
        if (
            db.scalar(
                select(func.count())
                .select_from(versions)
                .where(versions.c.owner == uid)
            )
            >= 1000
        ):
            raise HTTPException(429, "本地版本已达上限")
        project = db.scalar(
            select(projects.c.id).where(
                projects.c.owner == uid, projects.c.name == m.project
            )
        )
        if not project:
            project = identifier()
            db.execute(projects.insert().values(id=project, name=m.project, owner=uid))
        number = 1 + db.scalar(
            select(func.count())
            .select_from(versions)
            .where(versions.c.project == project)
        )
        manifest = m.model_dump(mode="json", exclude_none=True)
        digest = runner.digest([manifest, body.report])
        ident = identifier()
        db.execute(
            versions.insert().values(
                owner=uid,
                id=ident,
                project=project,
                number=number,
                created=accounts.now(),
                digest=digest,
                manifest=manifest,
            )
        )
        db.execute(
            reports.insert().values(owner=uid, version=ident, original=body.report)
        )
        return {"id": ident, "project": project, "number": number, "digest": digest}

    with studio.mutations, store.engine.begin() as db:
        studio.require(db, uid, "local")
        return receipt(db, uid, body, "upload", write)


@router.get("/versions")
def listing(request: Request):
    uid = request.state.user
    with store.engine.connect() as db:
        cols = [
            versions.c[k]
            for k in ("id", "project", "number", "created", "digest", "frozen")
        ]
        cols.extend(
            versions.c.manifest[k].as_string().label(k)
            for k in ("mode", "symbol", "benchmark", "start", "end")
        )
        return [
            dict(t)
            for t in db.execute(
                select(
                    *cols,
                    projects.c.name,
                    checks.c.result["match"].as_boolean().label("matched"),
                    checks.c.result["scope"].as_string().label("scope"),
                )
                .outerjoin(checks, checks.c.version == versions.c.id)
                .join(projects, projects.c.id == versions.c.project)
                .where(versions.c.owner == uid, projects.c.owner == uid)
                .order_by(versions.c.created.desc(), versions.c.number.desc())
            ).mappings()
        ]


@router.get("/versions/{ident}")
def detail(ident: str, request: Request):
    uid = request.state.user
    with store.engine.connect() as db:
        row = owned(db, uid, ident)
        return {
            **row._mapping,
            "verification": db.scalar(
                select(checks.c.result).where(
                    checks.c.owner == uid, checks.c.version == ident
                )
            ),
            "report": db.scalar(
                select(reports.c.original).where(
                    reports.c.owner == uid, reports.c.version == ident
                )
            ),
        }


_preflight = BoundedSemaphore(1)


class Confirmation(Input):
    digest: Hash


@router.post("/versions/{ident}/freeze")
def freeze(ident: str, body: Confirmation, request: Request):
    uid = request.state.user
    with store.engine.connect() as db:
        studio.require(db, uid, "local")
        v = owned(db, uid, ident)
        if v.digest != body.digest:
            raise HTTPException(409, "请核对版本摘要")
        hosted = v.manifest["mode"] == "A"
        if hosted and not v.frozen:
            studio.require(db, uid, "python")
    spec = None
    if hosted and not v.frozen:
        if not _preflight.acquire(blocking=False):
            raise HTTPException(429, "正在检查策略，请稍后重试")
        try:
            spec = runner.inspect_local(Manifest.model_validate(v.manifest))
        except (ValueError, ArithmeticError, KeyError, OSError, RecursionError) as exc:
            raise HTTPException(
                422, "WASI 策略检查失败，请检查源码、因子和调仓频率"
            ) from exc
        finally:
            _preflight.release()
    with studio.mutations, store.engine.begin() as db:
        studio.require(db, uid, "local")
        v = owned(db, uid, ident)
        if v.digest != body.digest:
            raise HTTPException(409, "请核对版本摘要")
        if not v.frozen:
            if hosted:
                studio.require(db, uid, "python")
            db.execute(
                update(versions)
                .where(
                    versions.c.owner == uid,
                    versions.c.id == ident,
                    versions.c.frozen.is_(None),
                )
                .values(frozen=accounts.now(), spec=spec)
            )
    return {"id": ident, "digest": v.digest, "frozen": True}


@router.get("/sdk.zip")
def sdk():
    from .sdk import SDK_VERSION, download

    return download(SDK_VERSION)


def official_plan(m, original):
    meta = original["provenance"]
    if (meta["sdk"], meta["engine"], meta["report"], meta["api"]) != (
        SDK_VERSION,
        ENGINE_VERSION,
        REPORT_VERSION,
        STRATEGY_API,
    ):
        raise ValueError("SDK 或引擎版本不匹配，请用原 Kit 离线复现")
    if m.mode == "A" and meta["runtime"] != "wasi":
        raise ValueError("托管版本须以 WASI 回测")
    raw = meta["plan"]
    if "source" in raw or "model" in raw:
        raise ValueError("运行参数包含禁止的字段")
    cfg = runner.Plan.model_validate(
        {
            **raw,
            "name": m.project[:60],
            "source": m.source or "# private",
            "packet": m.packet,
        }
    )
    spec = runner.Spec.model_validate(meta["spec"])
    runner.configuration(cfg, spec)
    model_hash = (
        runner.digest(m.model if spec.train else None)
        if m.mode == "A"
        else m.model["sha256"]
    )
    if (
        meta["name"] != m.project
        or cfg.trainFrom != m.start
        or cfg.end != m.end
        or cfg.capital != m.capital
        or cfg.symbol != m.symbol
        or cfg.benchmark != m.benchmark
        or cfg.snapshot != m.snapshot
        or cfg.versions != m.versions
        or spec.every != m.every
        or meta["snapshot"] != m.packet
        or meta["code"] != m.code_sha256
        or meta["parameters"] != runner.digest(m.parameters)
        or meta["parameters"] != runner.digest(cfg.parameters)
        or (m.mode == "A" and not spec.train and m.model != {})
        or meta["model"] != model_hash
        or m.costs.model_dump() != cfg.model_dump(include=set(Costs.model_fields))
    ):
        raise ValueError("运行清单与版本配置不匹配")
    return cfg


@router.post("/versions/{ident}/verify")
def verify(ident: str, request: Request):
    """Independent run, or ledger-only reconciliation. Original reports are immutable."""
    uid = request.state.user
    if not _preflight.acquire(blocking=False):
        raise HTTPException(429, "有复核任务进行中，请稍后重试")
    try:
        with store.engine.connect() as db:
            v = owned(db, uid, ident)
            m = Manifest.model_validate(v.manifest)
            hosted = m.mode == "A"
            flags = ("local", "python") if hosted else ("local",)
            rights = studio.require(db, uid, *flags)
            if not m.packet:
                raise HTTPException(409, "请使用官方 Kit 生成含快照的版本")
            old = db.scalar(
                select(checks.c.result).where(
                    checks.c.version == ident, checks.c.owner == uid
                )
            )
            if old is not None:
                return old
            if (
                db.scalar(
                    select(func.count())
                    .select_from(checks)
                    .where(
                        checks.c.owner == uid, checks.c.checked >= accounts.now()[:10]
                    )
                )
                >= rights.daily
            ):
                raise HTTPException(429, "今日复核额度已用完")
            original = db.scalar(
                select(reports.c.original).where(
                    reports.c.version == ident, reports.c.owner == uid
                )
            )

        def check():
            with store.engine.connect() as db:
                studio.require(db, uid, *flags)

        plan = official_plan(m, original)
        p = thaw(research_packets.resolve(m, m.packet))
        factory = runner.Sandbox if hosted else lambda _: Replay(original)
        cloud = runner.research(
            plan, p, factory, check, runtime="wasi" if hosted else "replay"
        )
        result = compare(original, cloud, scope="full" if hosted else "ledger")
        with store.engine.begin() as db:
            studio.require(db, uid, *flags)
            db.execute(
                checks.insert().values(
                    version=ident,
                    owner=uid,
                    checked=accounts.now(),
                    report=cloud,
                    result=result,
                )
            )
        return result
    except (
        ValueError,
        KeyError,
        ArithmeticError,
        OSError,
        TypeError,
        RecursionError,
    ) as exc:
        raise HTTPException(
            422, "独立复核失败，请核对策略、模型、数据与引擎版本"
        ) from exc
    finally:
        _preflight.release()


@router.get("/versions/{ident}/verification")
def verification(ident: str, request: Request):
    with store.engine.connect() as db:
        row = (
            db.execute(
                select(checks).where(
                    checks.c.owner == request.state.user, checks.c.version == ident
                )
            )
            .mappings()
            .first()
        )
        if not row:
            raise HTTPException(404, "未找到复核记录")
        return dict(row)
