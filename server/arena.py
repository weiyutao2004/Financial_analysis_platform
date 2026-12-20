"""Owner-scoped M1 replays. Only this module can move the two clocks."""

import itertools
import json
from datetime import UTC, datetime
from math import ceil
from secrets import SystemRandom
from threading import Lock
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, ValidationError
from sqlalchemy import (
    JSON,
    Column,
    Integer,
    LargeBinary,
    String,
    Table,
    insert,
    select,
    update,
)

from . import advisor, archive, portfolio, replay, store
from .analytics import Input
from .replay import Choice

router = APIRouter(prefix="/api/arena")
matches = Table(
    "fx_matches",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("version", Integer, nullable=False),
    Column("summary", JSON, nullable=False),
    Column("state", LargeBinary, nullable=False),
    Column("path", LargeBinary, nullable=False),
)
rng = SystemRandom()
locks = [Lock() for _ in range(128)]
PROMPT = "m1-v1"
SYSTEM = """匿名外汇交易。只根据收到的历史数据和自己的账户决策。价格已归一化，禁止猜测日期或调用工具。每次决策只返回一个 JSON 对象。action 只能是 wait、long、short、close、all、modify。long/short 可加仓，allocation 为余额保证金百分比 (0,100]，leverage 是正整数，不得超过 maxLeverage。close、modify 需 ticket，close 的 percent 是平仓百分比 (0,100]。all 平全部。stop 和 take 是相对入场价格的止损止盈百分比 [0,99]，0 为关闭。reason 不超过 120 字。下一根分钟开盘成交，跳空风控优先，止损止盈同时触及时先止损，保证金率每分钟开收盘检查。每 interval 根可操作一次。"""


class Setup(Input):
    mode: Literal["solo", "sync", "async"] = "solo"
    blind: Literal["random", "dates", "open"] = "random"
    symbol: str | None = Field(None, pattern=r"^[A-Z]{3}_[A-Z]{3}$")
    start: datetime | None = None
    end: datetime | None = None
    length: int = Field(240, ge=1, le=10080, strict=True)
    warm: int = Field(3000, ge=20, le=10080, strict=True)
    interval: int = Field(15, ge=1, le=240, strict=True)
    initial: float = Field(100000, ge=100, le=1e9)
    maxLeverage: int = Field(20, ge=1, le=100, strict=True)
    liquidation: float = Field(50, ge=1, le=100)
    spread: float | None = Field(None, ge=0, le=200)
    slip: float = Field(0, ge=0, le=200)
    fee: float = Field(0, ge=0, le=1e5)
    financing: float = Field(0, ge=0, le=100)
    agent: Literal["model", "ma"] = "model"
    budget: int = Field(100, ge=1, le=1000, strict=True)


class Move(Input):
    version: int = Field(gt=0, strict=True)
    op: Literal["act", "agent", "finish", "retry", "rematch", "budget"] = "act"
    choice: Choice | None = None
    budget: int | None = Field(None, ge=1, le=1000, strict=True)
    agent: Literal["model", "ma"] | None = None


def select_rows(cfg):
    if cfg.mode != "solo" and cfg.blind == "open":
        raise ValueError("对战需要匿名行情")
    symbols = [item["symbol"] for item in archive.catalog()]
    if cfg.blind == "open":
        symbols = [s for s in symbols if s == cfg.symbol]
    rng.shuffle(symbols)
    start = end = None
    if cfg.blind != "random":
        if not cfg.start:
            raise ValueError("请选择起始时间")
        start = int(
            cfg.start.replace(tzinfo=UTC).timestamp()
            if not cfg.start.tzinfo
            else cfg.start.timestamp()
        )
        if cfg.end:
            end = int(
                cfg.end.replace(tzinfo=UTC).timestamp()
                if not cfg.end.tzinfo
                else cfg.end.timestamp()
            )
            if end <= start or end - start > 21 * 86400:
                raise ValueError("起止时间区间无效")
    table = archive.days
    with store.engine.connect() as db:
        for symbol in symbols:
            index = db.execute(
                select(table.c.day, table.c.first, table.c.last, table.c.bars)
                .where(table.c.symbol == symbol)
                .order_by(table.c.day)
            ).all()
            if sum(d.bars for d in index) < cfg.warm + (
                cfg.length if end is None else 1
            ):
                continue
            anchors = [
                i
                for i, x in enumerate(index)
                if start is None or x.first <= start <= x.last
            ]
            rng.shuffle(anchors)
            for i in anchors[:64]:
                left = i
                n = 0
                while left and n < cfg.warm:
                    left -= 1
                    n += index[left].bars
                right = i
                n = 0
                while right < len(index) - 1 and (
                    index[right].last < end - 60 if end else n < cfg.length
                ):
                    right += 1
                    n += index[right].bars
                if right - left > 45:
                    continue
                data = db.scalars(
                    select(table.c.data)
                    .where(
                        table.c.symbol == symbol,
                        table.c.day.between(index[left].day, index[right].day),
                    )
                    .order_by(table.c.day)
                )
                rows = [b for buf in data for b in archive.unpack(buf)]
                choices = [
                    k
                    for k in range(cfg.warm, len(rows))
                    if index[i].first <= rows[k]["t"] <= index[i].last
                    and (
                        rows[k]["t"] == start
                        if start is not None
                        else k + cfg.length <= len(rows)
                    )
                ]
                if not choices:
                    continue
                k = rng.choice(choices)
                count = sum(start <= b["t"] < end for b in rows) if end else cfg.length
                if not 1 <= count <= 10080 or k + count > len(rows):
                    continue
                chosen = rows[k - cfg.warm : k + count]
                if end and chosen[-1]["t"] != end - 60:
                    continue
                # Do not bridge missing whole trading days. Weekend closure is expected.
                if any(
                    b["t"] - a["t"] > 6 * 3600
                    and not (
                        datetime.fromtimestamp(a["t"], UTC).weekday() == 4
                        and b["t"] - a["t"] <= 3 * 86400
                    )
                    for a, b in itertools.pairwise(chosen)
                ):
                    continue
                return symbol, chosen
    raise ValueError("分钟行情不足，请缩短预热或训练时长，或补齐日期区间")


def account(a, scale, reveal=False):
    def ticket(p):
        data = {
            k: p[k]
            for k in (
                "ticket",
                "side",
                "entryStep",
                "leverage",
                "allocation",
                "stop",
                "take",
                "margin",
                "floatPnl",
                "fees",
                "financing",
            )
        }
        data["price"] = round(p["price"] * scale, 8)
        if reveal:
            data.update(openTime=p["day"], closeTime=p.get("end"))
        if "exit" in p:
            data.update(
                exit=round(p["exit"] * scale, 8),
                exitStep=p["exitStep"],
                reason=p["reason"],
                cost=p["cost"],
                balance=p["balance"],
            )
        return data

    totals = portfolio.totals(a)
    return dict(
        balance=a["balance"],
        **{k: totals[k] for k in ("margin", "ratio", "equity", "free", "floatPnl")},
        positions=[ticket(p) for p in a["positions"]],
        history=[ticket(p) for p in a["history"]],
        metrics=replay.metrics(a),
        notice=a["notice"],
    )


def snapshot(rows, cfg, a):
    # The sole input for an external model. No timestamps, instrument keys,
    # raw prices, other player's choices, future rows or final performance.
    prefix = rows[: cfg["warm"] + a["step"]]
    scale = 100 / prefix[0]["mid"][3]
    bid, ask = replay.quote(prefix[-1], 3, cfg)
    state = account(a, scale)
    state["history"] = state["history"][-10:]
    series = {}
    for span, n in (("M1", 60), ("M15", 48), ("H1", 48)):
        bars = replay.visible(prefix, cfg["warm"], span, "mid", True)
        series[span] = [
            {key: bar[key] for key in ("o", "h", "l", "c", "complete")}
            for bar in bars[-n:]
        ]
        series[span + "Indicators"] = {
            k: v
            for k, v in bars[-1].items()
            if k
            in ("ma", "ema", "upper", "lower", "atr", "rsi", "macd", "signal", "hist")
        }
    return {
        "prices": series,
        "bid": round(bid * scale, 8),
        "ask": round(ask * scale, 8),
        "step": a["step"],
        "account": state,
        "recent": a["orders"][-5:],
        "rules": {
            k: cfg[k]
            for k in (
                "interval",
                "initial",
                "maxLeverage",
                "liquidation",
                "spread",
                "fee",
                "slip",
                "financing",
                "length",
            )
        },
    }


def decide(conn, features):
    text = advisor.complete(
        conn,
        [
            {"role": "system", "content": SYSTEM},
            {
                "role": "user",
                "content": json.dumps(features, ensure_ascii=False, allow_nan=False),
            },
        ],
    )
    try:
        return Choice.model_validate_json(
            text.removeprefix("```json").removesuffix("```").strip()
        )
    except ValidationError:
        raise ValueError("模型返回格式无效，本轮未推进") from None


def label(request, cfg):
    if cfg["mode"] == "solo":
        return ""
    if cfg["agent"] == "ma":
        return "MA20"
    return advisor.connection(request.state.model_scope).label


def initialize(request, cfg, symbol, rows):
    cfg["length"] = len(rows) - cfg["warm"]
    if (
        cfg["mode"] != "solo"
        and cfg["agent"] == "model"
        and ceil(cfg["length"] / cfg["interval"]) > cfg["budget"]
    ):
        raise ValueError("预计调用次数超过上限，请调整间隔或预算")
    return {
        "cfg": cfg,
        "symbol": symbol,
        "phase": "play",
        "human": replay.init(cfg, symbol),
        "bot": replay.init(cfg, symbol),
        "calls": 0,
        "model": label(request, cfg),
        "prompt": PROMPT,
        "error": "",
        "pending": None,
        "finished": False,
        "ranked": False,
    }


def seal(g, rows, ranked):
    cfg = g["cfg"]
    n = g["human"]["step"]
    g.update(finished=True, phase="done", ranked=ranked, error="", pending=None)
    g["benchmarks"] = (
        replay.benchmarks(g["symbol"], dict(cfg, length=n), rows) if n else {}
    )
    g["start"] = replay.stamp(rows[cfg["warm"]]["t"]) if n else None
    g["end"] = replay.stamp(rows[cfg["warm"] + n - 1]["t"] + 60)


def run_bot(request, g, rows):
    bot = g["bot"]
    cfg = g["cfg"]
    if cfg["agent"] == "ma":
        cutoff = cfg["warm"] + bot["step"]
        return replay.rule(rows[cutoff - 20 : cutoff], bot, cfg)
    conn = advisor.connection(request.state.model_scope)
    if conn.label != g["model"] or g["prompt"] != PROMPT:
        raise ValueError("模型或提示版本已变化，请恢复原配置")
    if g["calls"] >= cfg["budget"]:
        raise ValueError("已达到模型调用上限")
    g["calls"] += 1
    return decide(conn, snapshot(rows, cfg, bot))


def advance(request, g, rows, cmd):
    cfg = g["cfg"]
    mode = cfg["mode"]
    human, bot = g["human"], g["bot"]
    if g["finished"]:
        raise ValueError("本场已结束")
    if cmd.op == "budget":
        if not cmd.budget or cmd.budget <= cfg["budget"]:
            raise ValueError("请增加预算")
        cfg["budget"] = cmd.budget
        return
    if cmd.op == "finish":
        # An aborted duel discloses only the human prefix and never enters rankings.
        replay.finish(human, g["symbol"], cfg, rows[cfg["warm"] + human["step"] - 1])
        seal(g, rows, False)
        return
    if g["phase"] == "agent":
        if cmd.op != "agent":
            raise ValueError("请等待智能体复盘")
    elif g["pending"] is not None:
        if cmd.op != "retry":
            raise ValueError("决策已锁定，请重试本轮")
    else:
        if cmd.op != "act" or cmd.choice is None:
            raise ValueError("请提交交易决策")
        g["pending"] = cmd.choice.model_dump()
    g["error"] = ""
    if mode == "sync" or g["phase"] == "agent":
        try:
            decision = run_bot(request, g, rows)
        except ValueError as exc:
            g["error"] = str(exc)
            return
        replay.step(bot, g["symbol"], cfg, rows, decision)
    if g["phase"] == "play":
        replay.step(human, g["symbol"], cfg, rows, Choice(**g["pending"]))
        g["pending"] = None
    if human["step"] >= cfg["length"]:
        if mode == "async" and bot["step"] < cfg["length"]:
            g["phase"] = "agent"
        else:
            seal(g, rows, mode != "solo" and not g.get("rematch"))


def summary(g):
    cfg = g["cfg"]
    out = {
        "mode": cfg["mode"],
        "blind": cfg["blind"],
        "phase": g["phase"],
        "step": g["human"]["step"],
        "length": cfg["length"],
        "model": g["model"],
        "ranked": g["ranked"],
        "rematch": g.get("rematch", False),
    }
    if g["finished"] or cfg["blind"] == "open":
        out.update(symbol=g["symbol"])
    if g["finished"]:
        out.update(
            start=g["start"],
            end=g["end"],
            human=replay.metrics(g["human"]),
            calls=g["calls"],
        )
        if cfg["mode"] != "solo" and g["bot"]["step"] == cfg["length"]:
            out["bot"] = replay.metrics(g["bot"])
    return out


def view(g, rows, ident, version, span="M15", side="mid"):
    cfg = g["cfg"]
    reveal = g["finished"] or cfg["blind"] == "open"
    human = g["human"]
    visible = rows[: cfg["warm"] + human["step"]]
    scale = 1 if reveal else 100 / rows[0]["mid"][3]
    bid, ask = replay.quote(visible[-1], 3, cfg)

    def player(a):
        result = account(a, scale, reveal)
        result.update(orders=a["orders"], curve=a["curve"])
        return result

    result = summary(g)
    result.update(
        id=ident,
        version=version,
        cfg=cfg,
        calls=g["calls"],
        prompt=g["prompt"],
        error=g["error"],
        locked=g["pending"] is not None,
        bid=round(bid * scale, 8),
        ask=round(ask * scale, 8),
        human=player(human),
        bars=replay.visible(visible, cfg["warm"], span, side, not reveal),
        span=span,
        side=side,
        botStep=g["bot"]["step"],
    )
    if reveal:
        result["dates"] = [
            replay.stamp(r["t"] + 60) for r in visible[cfg["warm"] - 1 :]
        ]
    if g["finished"]:
        result["benchmarks"] = g["benchmarks"]
        if "bot" in result:
            result["bot"] = player(g["bot"])
    return result


def insert_match(request, g, rows):
    with store.engine.begin() as db:
        ident = db.execute(
            insert(matches).values(
                owner=request.state.user,
                version=1,
                summary=summary(g),
                state=archive.pack(g),
                path=archive.pack(rows),
            )
        ).inserted_primary_key[0]
    return {"id": ident, "version": 1}


@router.get("")
def listing(request: Request):
    with store.engine.connect() as db:
        items = [
            dict(r.summary, id=r.id, version=r.version)
            for r in db.execute(
                select(matches.c.id, matches.c.version, matches.c.summary)
                .where(matches.c.owner == request.state.user)
                .order_by(matches.c.id.desc())
            )
        ]
    return {"items": items, "symbols": [r["symbol"] for r in archive.catalog()]}


@router.post("")
def create(request: Request, cfg: Setup):
    try:
        symbol, rows = select_rows(cfg)
        options = cfg.model_dump(exclude={"start", "end", "symbol"})
        return insert_match(request, initialize(request, options, symbol, rows), rows)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e


def owned(request, ident):
    return (matches.c.id == ident) & (matches.c.owner == request.state.user)


def get(request, ident):
    with store.engine.connect() as db:
        row = db.execute(select(matches).where(owned(request, ident))).first()
    if not row:
        raise HTTPException(404, "训练不存在")
    return row


@router.get("/{ident}")
def read(
    request: Request,
    ident: int,
    span: Literal["M1", "M5", "M15", "M30", "H1", "H4", "D1"] = "M15",
    side: Literal["bid", "ask", "mid"] = "mid",
):
    r = get(request, ident)
    return view(
        archive.unpack(r.state), archive.unpack(r.path), ident, r.version, span, side
    )


@router.post("/{ident}")
def move(request: Request, ident: int, cmd: Move):
    with locks[ident % len(locks)]:
        r = get(request, ident)
        if r.version != cmd.version:
            raise HTTPException(409, "训练已更新，请重新读取")
        g = archive.unpack(r.state)
        rows = archive.unpack(r.path)
        try:
            if cmd.op == "rematch":
                if not g["ranked"]:
                    raise ValueError("请选择已完成的对战")
                cfg = dict(
                    g["cfg"],
                    mode="async",
                    agent=cmd.agent or g["cfg"]["agent"],
                    budget=cmd.budget or g["cfg"]["budget"],
                )
                clone = initialize(request, cfg, g["symbol"], rows)
                clone.update(human=g["human"], phase="agent", rematch=True)
                return insert_match(request, clone, rows)
            advance(request, g, rows, cmd)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        with store.engine.begin() as db:
            if (
                db.execute(
                    update(matches)
                    .where(owned(request, ident), matches.c.version == cmd.version)
                    .values(
                        version=r.version + 1, summary=summary(g), state=archive.pack(g)
                    )
                ).rowcount
                != 1
            ):
                raise HTTPException(409, "训练已更新，请重新读取")
        return {"id": ident, "version": r.version + 1}
