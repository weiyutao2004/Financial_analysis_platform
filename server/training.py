"""Private daily trading exercises. The server is the sole owner of the time cursor."""

from datetime import date
from secrets import SystemRandom
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field
from sqlalchemy import JSON, Column, Integer, String, Table, insert, select, update

from . import paper, portfolio, store
from .analytics import Input
from .onshore import CURRENCIES
from .spot import money

router = APIRouter(prefix="/api/training")
games = Table(
    "daily_exercises",
    store.schema,
    Column("id", Integer, primary_key=True),
    Column("owner", String, index=True, nullable=False),
    Column("version", Integer, nullable=False),
    Column("payload", JSON, nullable=False),
)

rng = SystemRandom()


class Setup(paper.Pair):
    mode: Literal["random", "dates", "open"] = "random"
    snapshot: int = Field(gt=0)
    length: int = Field(default=60, ge=2, le=2000, strict=True)
    start: date | None = None
    end: date | None = None
    initial: float = Field(100000, ge=100, le=1e9)
    spread: float = Field(2, ge=0, le=200)
    financing: float = Field(0, ge=0, le=100)
    fee: float = Field(0, ge=0, le=100000)


class Move(Input):
    version: int = Field(gt=0, strict=True)
    action: Literal["long", "short", "close", "next", "finish"]
    terms: paper.Terms | None = None
    ticket: int | None = Field(default=None, gt=0)
    percent: float = Field(100, gt=0, le=100)


def sample(cfg, m):
    pairs = [(cfg.origin, cfg.target)]
    if cfg.mode != "open":
        pairs = [
            (a, b) for a in sorted(CURRENCIES) for b in sorted(CURRENCIES) if a != b
        ]
        rng.shuffle(pairs)
    if cfg.mode != "random" and (
        not cfg.start
        or not cfg.end
        or cfg.end <= cfg.start
        or cfg.end.isoformat() > m.get("market_asof", m["asof"])[:10]
    ):
        raise ValueError("请选择快照范围内的起止日期")
    for origin, target in pairs:
        prices = paper.quotes(m, {"origin": origin, "target": target})
        days = sorted(prices)
        if cfg.mode == "random":
            if len(days) < cfg.length + 2:
                continue
            i = rng.randint(
                min(30, len(days) - cfg.length - 1), len(days) - cfg.length - 1
            )
            j = i + cfg.length
        else:
            start, end = cfg.start.isoformat(), cfg.end.isoformat()
            if (
                not days
                or days[0] > start
                and (date.fromisoformat(days[0]) - cfg.start).days > 7
                or days[-1] < end
                and (cfg.end - date.fromisoformat(days[-1])).days > 7
            ):
                continue
            indices = [n for n, d in enumerate(days) if start <= d <= end]
            if len(indices) < 3:
                continue
            i, j = indices[0], indices[-1]
            if j - i > 3000:
                continue
        return (
            origin,
            target,
            [(d, prices[d]) for d in days[max(0, i - 30) : j + 1]],
            min(i, 30),
        )
    raise ValueError("区间内有效报价不足，请更换区间或品种")


def initialize(cfg, m):
    origin, target, prices, warm = sample(cfg, m)
    a = portfolio.init(
        {
            "currency": origin,
            "fee": cfg.fee,
            "financing": cfg.financing,
            "initial": money(cfg.initial),
            "maxLeverage": 100,
            "liquidation": 50,
        }
    )
    a.update(
        mode=cfg.mode,
        spread=cfg.spread,
        snapshot=cfg.snapshot,
        symbol=target + "_" + origin,
        prices=prices,
        warm=warm,
        cursor=0,
        done=False,
        history=[],
        curve=[a["balance"]],
    )
    return a


def quote(a):
    day, px = a["prices"][a["warm"] + a["cursor"]]
    return day, {
        a["symbol"]: {
            "bid": px * (1 - a["spread"] / 10000),
            "ask": px * (1 + a["spread"] / 10000),
            "active": True,
        }
    }


def advance(a, cmd):
    if a["done"]:
        raise ValueError("训练已结束")
    symbol = a["symbol"]
    step = a["cursor"]
    last = len(a["prices"]) - a["warm"] - 1
    opening = cmd.action in ("long", "short")
    if opening and (not cmd.terms or step + 1 >= last):
        raise ValueError("请设置交易参数并预留平仓时间")
    if cmd.action == "close" and not any(
        p["ticket"] == cmd.ticket for p in a["positions"]
    ):
        raise ValueError("请选择持仓")
    # Validate sizing against the visible quote only. Even rejected *next*
    # fills consume their period, so rejection cannot be used as a price oracle.
    if opening:
        from copy import deepcopy

        day, qs = quote(a)
        order = {
            "action": cmd.action,
            "terms": cmd.terms.model_dump(),
            "symbol": symbol,
        }
        portfolio.enter(deepcopy(a), order, qs, day)
    if cmd.action != "finish":
        a["cursor"] += 1
    day, qs = quote(a)
    a["notice"] = ""
    closed = portfolio.risk(a, qs, day, symbol)
    if not closed:
        try:
            if opening:
                p = portfolio.enter(a, order, qs, day)
                p["entryStep"] = a["cursor"]
            elif cmd.action == "close":
                p = next(p for p in a["positions"] if p["ticket"] == cmd.ticket)
                closed.append(portfolio.leave(a, p, qs, day, "手动平仓", cmd.percent))
        except ValueError as exc:
            a["notice"] = str(exc)
    elif cmd.action not in ("next", "finish"):
        a["notice"] = "已触发风控，本期指令已取消"
    if (
        a["cursor"] == last
        or cmd.action == "finish"
        or portfolio.totals(a)["equity"] <= 0
    ):
        a["done"] = True
        for p in list(a["positions"]):
            closed.append(portfolio.leave(a, p, qs, day, "结束结算"))
    for r in closed:
        r["exitStep"] = a["cursor"]
        a["history"].append(r)
    equity = portfolio.record(a)
    if cmd.action == "finish":
        a["curve"][-1] = equity
    else:
        a["curve"].append(equity)


def view(a, ident, version, summary=False):
    reveal = a["done"] or a["mode"] == "open"
    i = a["warm"]
    out = {
        "id": ident,
        "version": version,
        "mode": a["mode"],
        "done": a["done"],
        "step": a["cursor"],
        "length": len(a["prices"]) - i - 1,
        "equity": portfolio.totals(a)["equity"],
    }
    if reveal:
        out.update(
            symbol=a["symbol"],
            start=a["prices"][i][0],
            end=a["prices"][i + a["cursor"]][0],
        )
    if summary:
        return out
    # Positive allowlist. No raw order payloads, market references, dates, unit sizes
    # or future observations are sent to active anonymous sessions.
    scale = 1 if reveal else 100 / a["prices"][0][1]

    def ticket(p):
        row = {
            k: p[k]
            for k in (
                "ticket",
                "side",
                "entryStep",
                "margin",
                "leverage",
                "stop",
                "take",
                "fees",
                "financing",
                "floatPnl",
            )
        }
        row["price"] = p["price"] * scale
        if "exit" in p:
            row.update(
                exit=p["exit"] * scale,
                exitStep=p["exitStep"],
                pnl=p["pnl"],
                reason=p["reason"],
                balance=p["balance"],
            )
        if reveal:
            row.update(day=p["day"], end=p.get("end"), units=p["units"])
        return row

    out.update(
        {
            k: a[k]
            for k in (
                "balance",
                "warm",
                "curve",
                "spread",
                "drawdown",
                "trades",
                "wins",
            )
        }
    )
    totals = portfolio.totals(a)
    out.update({k: totals[k] for k in ("margin", "free", "floatPnl", "ratio")})
    out.update(
        initial=a["config"]["initial"],
        fee=a["config"]["fee"],
        financing=a["config"]["financing"],
        notice=a.get("notice", ""),
        positions=[ticket(p) for p in a["positions"]],
        history=[ticket(p) for p in a["history"]],
        path=[
            [d if reveal else str(n - i), price * scale]
            for n, (d, price) in enumerate(a["prices"][: i + a["cursor"] + 1])
        ],
    )
    if a["done"]:
        earned = [p["pnl"] for p in a["history"] if p["pnl"] > 0]
        lost = [-p["pnl"] for p in a["history"] if p["pnl"] < 0]
        out["payoff"] = (
            (sum(earned) / len(earned)) / (sum(lost) / len(lost))
            if lost and earned
            else None
        )
        out["cost"] = money(
            sum(
                p["fees"]
                + p["financing"]
                + p["units"]
                * (
                    a["prices"][i + p["entryStep"]][1]
                    + a["prices"][i + p["exitStep"]][1]
                )
                * a["spread"]
                / 10000
                for p in a["history"]
            )
        )
        out["snapshot"] = a["snapshot"]
        out["benchmarks"] = {}
        for side in ("long", "short"):
            ref = portfolio.init(a["config"])
            for n in range(1, a["cursor"] + 1):
                day, qs = quote({**a, "cursor": n})
                if n == 1:
                    try:
                        portfolio.enter(
                            ref,
                            {
                                "action": side,
                                "symbol": a["symbol"],
                                "terms": paper.Terms(
                                    leverage=1, allocation=100
                                ).model_dump(),
                            },
                            qs,
                            day,
                        )
                    except ValueError:
                        break
                portfolio.risk(ref, qs, day, a["symbol"])
            out["benchmarks"][side] = (
                portfolio.totals(ref)["equity"] if ref["serial"] else None
            )
    return out


@router.get("")
def listing(request: Request):
    with store.engine.connect() as db:
        return [
            view(r.payload, r.id, r.version, True)
            for r in db.execute(
                select(games)
                .where(games.c.owner == request.state.user)
                .order_by(games.c.id.desc())
            )
        ]


@router.post("")
def create(cfg: Setup, request: Request):
    m = store.market(cfg.snapshot)
    if not m:
        raise HTTPException(404, "快照不存在")
    try:
        a = initialize(cfg, m)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    with store.engine.begin() as db:
        ident = db.execute(
            insert(games).values(owner=request.state.user, version=1, payload=a)
        ).inserted_primary_key[0]
    return view(a, ident, 1)


def owned(request, ident):
    return (games.c.id == ident) & (games.c.owner == request.state.user)


def get(request, ident):
    with store.engine.connect() as db:
        r = db.execute(select(games).where(owned(request, ident))).first()
    if not r:
        raise HTTPException(404, "训练不存在")
    return r


@router.get("/latest")
def latest():
    current = store.core_snapshot()
    if not current:
        raise HTTPException(404, "尚无行情，请先同步数据")
    return current


@router.get("/{ident}")
def read(ident: int, request: Request):
    r = get(request, ident)
    return view(r.payload, ident, r.version)


@router.post("/{ident}")
def move(ident: int, cmd: Move, request: Request):
    r = get(request, ident)
    conflict = HTTPException(409, "训练已更新，请重新读取")
    if r.version != cmd.version:
        raise conflict
    try:
        advance(r.payload, cmd)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    with store.engine.begin() as db:
        if (
            db.execute(
                update(games)
                .where(owned(request, ident), games.c.version == cmd.version)
                .values(payload=r.payload, version=cmd.version + 1)
            ).rowcount
            != 1
        ):
            raise conflict
    return view(r.payload, ident, cmd.version + 1)
