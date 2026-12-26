"""Administrator-only maintenance. Never accept a client-supplied snapshot or URL."""

import asyncio
import math
import os
from datetime import UTC, date, datetime
from threading import Lock
from time import time
from typing import Literal

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, SecretStr

from . import accounts, credit, market, oanda, onshore, research, store
from .analytics import Input
from .portfolio import convertible

router = APIRouter(prefix="/api/admin")
refresh_lock = Lock()
config_lock = Lock()


class Revision(Input):
    base: int = Field(gt=0)
    restore: int | None = Field(default=None, gt=0)
    scope: Literal["market", "onshore", "credit", "benchmarks", "funds"] = "onshore"
    code: str = Field(default="", max_length=64)
    rows: str = Field(default="", max_length=250000)
    reason: str = Field(min_length=3, max_length=180)
    publish: bool = False


def edit(s, cfg):
    code = cfg.code
    fund = cfg.scope == "funds"
    if fund:
        product = s["research"]["funds"][code]
        index = {r["day"]: r for r in product["rows"]}
        field = {
            "rate": "rate",
            "domestic": "income",
            "income": "income",
            "nav": "index",
            "etf": "index",
        }[product["kind"]]
        low, high = {"rate": (-5, 50), "income": (-50, 100), "index": (0.000001, 1e9)}[
            field
        ]
        group = s["research"]
        report = group["reports"].get(product.get("source", code))
    else:
        group = s if cfg.scope == "market" else s[cfg.scope]
        index = group["series"][code]
        report = group["reports"][code]
        low, high = -5, 40
        if cfg.scope == "onshore":
            if code.isdigit():
                low, high = -50, 100
            elif code == "boc":
                low, high = 4, 12
            else:
                _, low, high = onshore.COUNTRIES[onshore.KEYS[code]]
        if cfg.scope == "benchmarks":
            low, high = -5, 30
        if cfg.scope == "market" and code in ("fx", "inverse"):
            low, high = (3, 15) if code == "fx" else (0.06, 0.34)
    example = next(iter(index.values()), None)
    if example is None:
        raise ValueError("请先同步此序列")
    width = len(example) if isinstance(example, list) else 1
    changes = []
    seen = set()
    for line in cfg.rows.lstrip("\ufeff").strip().splitlines():
        d, *values = line.strip().split(",")
        day = date.fromisoformat(d)
        if day.isoformat() != d or d in seen or d > s["asof"][:10] or day.year < 1902:
            raise ValueError("日期重复、格式错误或晚于快照")
        seen.add(d)
        vals = list(map(float, values))
        if len(vals) != width or not all(
            math.isfinite(n) and low <= n <= high for n in vals
        ):
            raise ValueError(f"每行日期后应有 {width} 个有效值，范围 {low} 至 {high}")
        if cfg.scope == "onshore":
            if code == "boc" and (vals[0] > vals[1] or vals[1] / vals[0] > 1.1):
                raise ValueError("现汇买卖价异常")
            if code in onshore.KEYS and day.weekday() >= 5:
                raise ValueError("参考汇率应为工作日")
        if cfg.scope == "benchmarks" and code == "SGD" and d not in index:
            raise ValueError("SORA 新增记录需要计息日期，请使用数据同步")
        if cfg.scope == "onshore" and code.isdigit():
            recent = s["research"]["funds"].get(code, {}).get("rows", [])
            if any(r["day"] == d and r.get("income") is not None for r in recent):
                raise ValueError("近期基金记录优先，请在货币基金中修改")
        value = vals if isinstance(example, list) else vals[0]
        before = index.get(d)
        if fund:
            if field == "income" and product["kind"] == "income" and not before:
                raise ValueError("新增记录需要披露日，请用基金文件导入")
            value = {**(before or {}), "day": d, field: value}
        if value != before:
            changes.append({"day": d, "before": before, "after": value})
            index[d] = value
    if not changes:
        raise ValueError("没有变化或输入为空")
    if fund:
        product["rows"] = [index[k] for k in sorted(index)]
        if product["kind"] == "income":
            # Recompute every later total return index after a daily correction.
            research.fund(
                product["name"],
                product["currency"],
                "income",
                product["rows"],
                date.fromisoformat(s["asof"][:10]),
            )
        if product["kind"] == "domestic":
            product.pop("check", None)
    else:
        group["series"][code] = dict(sorted(index.items()))
    if report:
        report.update(state="人工修订", sha256=None, error=cfg.reason)
        if not fund or product.get("source") == code:
            report.update(first=min(index), last=max(index), count=len(index))
            if "age" in report:
                report["age"] = (
                    date.fromisoformat(s["asof"][:10]) - date.fromisoformat(max(index))
                ).days
                if "stale" in report:
                    report["stale"] = report["age"] > (70 if code == "monthly" else 5)
    if cfg.scope in ("market", "credit"):
        if cfg.scope == "market":
            market.validate(
                code, list(index.items()), date.fromisoformat(s["asof"][:10])
            )
        s["checks"] = market.cross_checks(s["series"])
        if s.get("credit"):
            s["checks"].extend(credit.benchmarks(s))
    return changes


@router.post("/revision")
def revision(body: Revision, request: Request):
    if not refresh_lock.acquire(False):
        raise HTTPException(409, "已有同步或发布任务")
    try:
        current = store.market()
        if not current or current["id"] != body.base:
            raise HTTPException(409, "快照已更新，请重新读取")
        if body.restore:
            s = store.market(body.restore)
            if not s or s["id"] >= body.base:
                raise HTTPException(422, "请选择较早的快照")
            changes = [
                {"before": body.base, "after": body.restore, "day": s["asof"][:10]}
            ]
        else:
            s = current
            try:
                changes = edit(s, body)
            except (ValueError, KeyError, IndexError, TypeError) as e:
                raise HTTPException(
                    422,
                    str(e)[:150]
                    if isinstance(e, ValueError)
                    else "序列不存在或数据格式不正确",
                ) from None
        result = {"count": len(changes), "preview": changes[:12]}
        if body.publish:
            s.pop("id", None)
            s["revision"] = {
                "base": body.base,
                "reason": body.reason,
                "restore": body.restore,
                "time": datetime.now(UTC).isoformat(),
                "dataset": None if body.restore else body.scope + "/" + body.code,
                "count": len(changes),
            }
            result["id"] = store.save_market(s, kind="revision", expected=body.base)[
                "id"
            ]
        return result
    finally:
        refresh_lock.release()


class Connection(Input):
    token: SecretStr | None = Field(default=None, max_length=512)
    account: str = Field(default="", max_length=80)
    symbols: str = Field(max_length=256)
    apply: bool = False
    lookup: bool = False


def locked():
    return any(
        k in os.environ
        for k in ("OANDA_API_TOKEN", "OANDA_ACCOUNT_ID", "OANDA_INSTRUMENTS")
    )


class QuotePolicy(Input):
    seconds: int = Field(strict=True, ge=1, le=120)


@router.put("/quote-policy")
def quote_policy(body: QuotePolicy, request: Request):
    request.app.state.feed.set_quote_age(body.seconds)
    return body


@router.get("/oanda")
def config(request: Request):
    feed = request.app.state.feed
    cfg = feed.cfg
    return {
        "quoteAge": feed.quote_age,
        "configured": bool(cfg),
        "locked": locked(),
        "account": cfg.account if cfg else "",
        "symbols": ",".join(cfg.symbols) if cfg else oanda.DEFAULT,
        "error": feed.error,
        "connected": bool(feed.last_message and time() - feed.last_message <= 12),
    }


async def check_feed(cfg):
    async with asyncio.timeout(50), httpx.AsyncClient() as client:
        api = oanda.Practice(cfg, client)
        pairs = await api.discover()
        if set(cfg.symbols) != set(pairs):
            raise oanda.FeedError("账户不支持全部订阅品种")
        if {q["symbol"] for q in await api.snapshot()} != set(pairs):
            raise oanda.FeedError("品种报价不完整")
        for symbol in pairs:
            if not await api.candles(symbol, 30):
                raise oanda.FeedError("分钟线不可用")
        async for quote in api.stream():
            return bool(
                quote
                and quote["active"]
                and -0.5 <= time() - quote["ts"] <= oanda.MAX_AGE
            )
        raise oanda.FeedError("未收到流式消息")


@router.post("/oanda")
async def configure(body: Connection, request: Request):
    if not config_lock.acquire(False):
        raise HTTPException(409, "连接检查进行中")
    try:
        feed = request.app.state.feed
        if locked() and (body.apply or body.token):
            raise HTTPException(409, "环境变量锁定配置")
        token = (
            body.token.get_secret_value()
            if body.token
            else feed.cfg.token
            if feed.cfg
            else ""
        )
        symbols = tuple(
            dict.fromkeys(
                x.strip().upper().replace("/", "_") for x in body.symbols.split(",")
            )
        )
        if body.lookup:
            cfg = oanda.validate(oanda.Settings(token, body.account))
            async with httpx.AsyncClient() as client:
                return {
                    "symbols": sorted(await oanda.Practice(cfg, client).instruments())
                }
        cfg = oanda.validate(oanda.Settings(token, body.account, symbols))
        fresh = await check_feed(cfg)
        if body.apply:
            if not accounts.identify(request):
                raise HTTPException(401, "登录已过期")
            with feed.lock:
                if feed.cfg and not fresh:
                    raise HTTPException(409, "尚无新鲜报价，保留原配置")
                routes = {s: {"bid": 1.0, "ask": 1.0, "active": True} for s in symbols}
                if any(
                    not convertible(p["symbol"], book["config"]["currency"], routes)
                    for _, book in feed.ledger.books.values()
                    for p in book["positions"]
                ):
                    raise HTTPException(409, "仍有未平仓头寸依赖原订阅，无法移除")
                if any(
                    not convertible(
                        o["symbol"],
                        feed.ledger.books[book][1]["config"]["currency"],
                        routes,
                    )
                    for book, o in feed.ledger.pending.items()
                ):
                    raise HTTPException(409, "待成交订单依赖原订阅，无法移除")
                oanda.save_config(cfg)
                feed.disconnect("正在切换行情")
            await feed.stop()
            with feed.lock:
                feed.cfg = cfg
                feed.quotes.clear()
                feed.pairs.clear()
                feed.bars.clear()
                feed.history_errors.clear()
                feed.rev.clear()
                feed.error = ""
            feed.start()
        return {"fresh": fresh, "saved": body.apply}
    except oanda.READ_ERRORS as exc:
        raise HTTPException(422, oanda.diagnostic(exc)) from None
    finally:
        config_lock.release()
