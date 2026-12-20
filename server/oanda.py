"""Read-only OANDA v20 Practice client. Run python -m server.oanda --check."""

import argparse
import asyncio
import getpass
import json
import os
import re
import sys
import tempfile
from dataclasses import dataclass, field
from datetime import UTC, datetime
from math import isfinite
from pathlib import Path
from time import time

import httpx

REST = "https://api-fxpractice.oanda.com/v3"
STREAM = "https://stream-fxpractice.oanda.com/v3"
CONFIG = Path(__file__).resolve().parents[1] / "data" / "oanda.env"
DEFAULT = "EUR_USD,USD_JPY,GBP_USD,USD_CNH"
MAX_AGE = 5
WINDOW = 3600


class FeedError(Exception):
    """Only fixed, public diagnostics may be displayed in the UI."""


# Keep network, decoding and authorization failures free of request data.
READ_ERRORS = (
    FeedError,
    httpx.HTTPError,
    OSError,
    ValueError,
    KeyError,
    IndexError,
    TypeError,
    AttributeError,
    ArithmeticError,
)


@dataclass(frozen=True)
class Settings:
    token: str = field(repr=False)
    account: str = field(default="", repr=False)
    symbols: tuple[str, ...] = tuple(DEFAULT.split(","))


def settings():
    values = {}
    path = CONFIG.with_suffix(".enc")
    if path.exists() and not any(
        key in os.environ
        for key in ("OANDA_API_TOKEN", "OANDA_ACCOUNT_ID", "OANDA_INSTRUMENTS")
    ):
        from cryptography.fernet import InvalidToken

        from .accounts import vault

        try:
            data = json.loads(vault().decrypt(path.read_bytes()))
            return validate(
                Settings(data["token"], data["account"], tuple(data["symbols"]))
            )
        except InvalidToken:
            raise FeedError("无法解密行情配置，请检查主密钥") from None
    if CONFIG.is_file():
        if os.name == "posix" and CONFIG.stat().st_mode & 0o077:
            raise FeedError("请先执行 chmod 600 data/oanda.env 保护密钥")
        for line in CONFIG.read_text(encoding="utf-8-sig").splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            key, sep, value = line.partition("=")
            if not sep:
                raise FeedError("请检查 data/oanda.env 的配置格式")
            values[key.strip()] = value.strip()

    def read(key, default=""):
        return os.environ.get(key, values.get(key, default)).strip()

    token = read("OANDA_API_TOKEN")
    if not token:
        return None
    account = read("OANDA_ACCOUNT_ID")
    symbols = tuple(
        dict.fromkeys(
            s.strip().upper().replace("/", "_")
            for s in read("OANDA_INSTRUMENTS", DEFAULT).split(",")
        )
    )
    return validate(Settings(token, account, symbols))


def validate(cfg):
    if not re.fullmatch(r"[!-~]{1,512}", cfg.token) or (
        cfg.account and not re.fullmatch(r"[0-9]+(?:-[0-9]+){1,6}", cfg.account)
    ):
        raise FeedError("请检查 OANDA 的令牌和模拟账号格式")
    if not 1 <= len(cfg.symbols) <= 16 or any(
        not re.fullmatch("[A-Z]{3}_[A-Z]{3}", s) for s in cfg.symbols
    ):
        raise FeedError(
            "OANDA_INSTRUMENTS 需为 1 至 16 个逗号分隔的货币对，例如 EUR_USD,USD_JPY"
        )
    return cfg


def timestamp(value):
    dt = datetime.fromisoformat(value)
    if not dt.tzinfo:
        raise ValueError("missing timezone")
    return dt.astimezone(UTC)


def price(value):
    v = float(value)
    if not isfinite(v) or v <= 0:
        raise ValueError("invalid price")
    return v


def quote(msg):
    """Preserve non-tradable status. Never use closeout prices as executable quotes."""
    dt = timestamp(msg["time"])
    active = (
        msg.get("tradeable", msg.get("status") == "tradeable") is True
        and msg.get("status", "tradeable") == "tradeable"
    )
    b, a = msg.get("bids"), msg.get("asks")
    bid = max(
        (price(v["price"]) for v in b or [] if float(v.get("liquidity", 1)) > 0),
        default=None,
    )
    ask = min(
        (price(v["price"]) for v in a or [] if float(v.get("liquidity", 1)) > 0),
        default=None,
    )
    if not bid or not ask or bid > ask:
        active = False
        bid = ask = None
    return {
        "symbol": msg["instrument"],
        "time": dt.isoformat(timespec="microseconds"),
        "ts": dt.timestamp(),
        "bid": bid,
        "ask": ask,
        "active": active,
    }


def candle(row):
    dt = timestamp(row["time"])
    if dt.second or dt.microsecond:
        raise ValueError("unaligned M1")
    out = {
        "t": int(dt.timestamp()),
        "count": int(row["volume"]),
        "complete": row["complete"] is True,
        "official": True,
    }
    for key in ("bid", "ask", "mid"):
        o, h, low, c = [price(row[key][k]) for k in "ohlc"]
        if not low <= min(o, c) <= max(o, c) <= h:
            raise ValueError("invalid candle")
        out[key] = [o, h, low, c]
    if out["count"] < 0 or any(
        x > y for x, y in zip(out["bid"], out["ask"], strict=True)
    ):
        raise ValueError("crossed candle")
    return out


def check(response):
    if response.status_code in (401, 403):
        raise FeedError("OANDA 拒绝授权，请核对 Practice 令牌、账户地区和 v20 权限")
    if response.status_code == 429:
        raise FeedError("OANDA 请求频率受限，请稍后再试")
    if response.status_code != 200:
        raise FeedError(f"OANDA 请求失败，HTTP {response.status_code}")


def diagnostic(exc):
    if isinstance(exc, FeedError):
        return str(exc)
    if isinstance(exc, httpx.ProxyError):
        return "代理未能连接 OANDA Practice，请检查两个行情域名的网络权限"
    if isinstance(exc, httpx.HTTPError | TimeoutError):
        return "OANDA 连接中断或超时，请检查服务器网络、代理与 TLS 配置"
    if isinstance(
        exc,
        (ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError),
    ):
        return "OANDA 数据格式或价格校验未通过"
    return "读取配置或保存行情失败，请检查文件权限和数据库"


class Practice:
    def __init__(self, cfg, client):
        self.cfg = validate(cfg)
        self.client = client
        self.headers = {
            "Authorization": "Bearer " + cfg.token,
            "Accept-Datetime-Format": "RFC3339",
        }

    async def get(self, path, **params):
        r = await self.client.get(
            REST + path,
            params=params,
            headers=self.headers,
            follow_redirects=False,
            timeout=15,
        )
        check(r)
        return r.json()

    async def instruments(self):
        accounts = [a["id"] for a in (await self.get("/accounts"))["accounts"]]
        if not accounts:
            raise FeedError("令牌下没有可用的模拟账户")
        if not self.cfg.account and len(accounts) > 1:
            raise FeedError("存在多个模拟账户，请指定 OANDA_ACCOUNT_ID 后重启")
        account = self.cfg.account or accounts[0]
        if account not in accounts or not re.fullmatch(
            r"[0-9]+(?:-[0-9]+){1,6}", account
        ):
            raise FeedError("找不到指定的 Practice 账户")
        self.path = "/accounts/" + account
        rows = (await self.get(self.path + "/instruments"))["instruments"]
        return {
            r["name"]: r
            for r in rows
            if r.get("type") == "CURRENCY"
            and re.fullmatch("[A-Z]{3}_[A-Z]{3}", r["name"])
        }

    async def discover(self):
        valid = await self.instruments()
        self.pairs = {
            s: {
                "digits": int(valid[s]["displayPrecision"]),
                "pip": 10.0 ** int(valid[s]["pipLocation"]),
            }
            for s in self.cfg.symbols
            if s in valid
        }
        if not self.pairs:
            raise FeedError("当前 Practice 账户没有所选货币对")
        return self.pairs

    async def candles(self, symbol, count=WINDOW):
        if symbol not in self.pairs:
            raise FeedError("该账户不支持所选货币对")
        data = await self.get(
            "/instruments/" + symbol + "/candles",
            granularity="M1",
            price="MBA",
            count=count,
            smooth="false",
        )
        if data["instrument"] != symbol or data["granularity"] != "M1":
            raise FeedError("OANDA 返回了不同的品种或周期")
        return [candle(c) for c in data["candles"]]

    async def snapshot(self):
        rows = await self.get(self.path + "/pricing", instruments=",".join(self.pairs))
        return [quote(q) for q in rows["prices"] if q["instrument"] in self.pairs]

    async def stream(self):
        async with self.client.stream(
            "GET",
            STREAM + self.path + "/pricing/stream",
            params={"instruments": ",".join(self.pairs), "snapshot": "true"},
            headers=self.headers,
            timeout=httpx.Timeout(15, connect=10),
            follow_redirects=False,
        ) as r:
            check(r)
            async for line in r.aiter_lines():
                if not line.strip():
                    continue
                msg = json.loads(line)
                if msg.get("type") == "HEARTBEAT":
                    yield None
                elif msg.get("type") == "PRICE" and msg["instrument"] in self.pairs:
                    yield quote(msg)
                else:
                    raise FeedError("行情流返回了无法识别的消息")
            raise FeedError("OANDA 报价流已结束")


async def probe(cfg, transport=None):
    async with httpx.AsyncClient(transport=transport) as client:
        api = Practice(cfg, client)
        pairs = await api.discover()
        print("Practice 账户验证通过，可用品种", ", ".join(pairs))
        missing = set(cfg.symbols) - pairs.keys()
        if missing:
            print("账户未提供", ", ".join(sorted(missing)))
        snapshot = await api.snapshot()
        if not snapshot:
            raise FeedError("所选品种未收到报价快照")
        for s in sorted(pairs.keys() - {q["symbol"] for q in snapshot}):
            print(s, "未收到报价快照")
        for q in snapshot:
            print(
                q["symbol"],
                q["time"],
                q["bid"],
                q["ask"],
                "可交易"
                if q["active"] and -0.5 <= time() - q["ts"] <= MAX_AGE
                else "休市或报价不可用",
            )
        for s in pairs:
            bars = await api.candles(s, 120)
            if not bars:
                raise FeedError("未收到 M1 行情")
            print(
                s,
                len(bars),
                "根 M1，末根起始 UTC",
                datetime.fromtimestamp(bars[-1]["t"], UTC).isoformat(),
            )
        async with asyncio.timeout(18):
            async for q in api.stream():
                if q is None:
                    print("已收到流式心跳，尚未验证活跃报价")
                else:
                    age = time() - q["ts"]
                    print("已收到流式报价", q["symbol"], q["time"], q["bid"], q["ask"])
                    if q["active"] and -0.5 <= age <= MAX_AGE:
                        print("可交易双边报价，距今", round(age, 3), "秒")
                    else:
                        print("休市、报价过期或服务器时间异常，尚未验证活跃报价")
                break


def configure():
    if not sys.stdin.isatty():
        raise FeedError("请在交互终端运行 --setup")
    token = getpass.getpass("Practice API 令牌（隐藏输入） ").strip()
    account = input("模拟账户 ID（仅有一个可回车） ").strip()
    instruments = input(f"订阅品种（回车使用 {DEFAULT}） ").strip() or DEFAULT
    cfg = validate(
        Settings(
            token,
            account,
            tuple(s.strip().upper().replace("/", "_") for s in instruments.split(",")),
        )
    )
    CONFIG.parent.mkdir(exist_ok=True, mode=0o700)
    if CONFIG.with_suffix(".enc").exists():
        from .admin import save_config

        save_config(cfg)
        print("已加密更新 data/oanda.enc，环境变量优先，重启服务后生效。")
        return
    with tempfile.NamedTemporaryFile(mode="w", dir=CONFIG.parent, delete=False) as f:
        f.write(
            f"OANDA_API_TOKEN={token}\nOANDA_ACCOUNT_ID={account}\nOANDA_INSTRUMENTS={','.join(cfg.symbols)}\n"
        )
    os.replace(f.name, CONFIG)
    print("已保存到 data/oanda.env，环境变量优先，重启服务后生效。")


def main():
    p = argparse.ArgumentParser(description="OANDA Practice 只读行情配置和自检")
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--setup", action="store_true")
    group.add_argument("--check", action="store_true")
    group.add_argument("--prompt", action="store_true", help="临时输入令牌自检，不保存")
    args = p.parse_args()
    try:
        if args.setup:
            configure()
            return
        if args.prompt and not sys.stdin.isatty():
            raise FeedError("请在交互终端运行 --prompt")
        cfg = (
            Settings(getpass.getpass("Practice API 令牌（不保存） ").strip())
            if args.prompt
            else settings()
        )
        if not cfg:
            raise FeedError(
                "未配置 OANDA_API_TOKEN，请先运行 python -m server.oanda --setup"
            )
        asyncio.run(probe(cfg))
    except READ_ERRORS as exc:
        raise SystemExit(diagnostic(exc)) from None


if __name__ == "__main__":
    main()
