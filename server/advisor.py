"""Read-only model adapter and reproducible research evidence."""

import json
import os
from dataclasses import dataclass, field
from datetime import date
from typing import Literal
from urllib.parse import urlsplit

import httpx
from pydantic import Field, SecretStr, ValidationError

from . import paper, rate_data, spot
from .analytics import Input

PROVIDERS = {
    "openai": "https://api.openai.com/v1",
    "deepseek": "https://api.deepseek.com/v1",
    "qwen": "https://dashscope.aliyuncs.com/compatible-mode/v1",
}
SESSIONS = {}


class Configuration(Input):
    provider: Literal["openai", "deepseek", "qwen", "server", "off"]
    model: str = Field(default="", max_length=120, pattern=r"^[a-zA-Z0-9._:/-]*$")
    key: SecretStr | None = None


@dataclass(frozen=True)
class Connection:
    provider: str
    model: str
    url: str
    key: str = field(repr=False)

    @property
    def label(self):
        return self.provider + " / " + self.model


def server_connection():
    model = os.getenv("HENGCHUAN_AI_MODEL", "").strip()
    url = os.getenv("HENGCHUAN_AI_BASE_URL", PROVIDERS["openai"]).strip().rstrip("/")
    key = os.getenv("HENGCHUAN_AI_KEY", "").strip()
    if not model:
        return None
    try:
        parts = urlsplit(url)
        local = parts.hostname in ("localhost", "127.0.0.1", "::1")
        if (
            (parts.scheme != "https" and not (local and parts.scheme == "http"))
            or not parts.hostname
            or parts.username is not None
            or parts.query
            or parts.fragment
            or (not local and not key)
        ):
            return None
    except ValueError:
        return None
    return Connection("server", model, url, key)


def configure(user, cfg):
    if cfg.provider == "off":
        SESSIONS[user] = None
    elif cfg.provider == "server":
        if not (conn := server_connection()):
            raise ValueError("服务器未设置有效的模型和服务地址")
        SESSIONS[user] = conn
    else:
        key = cfg.key.get_secret_value().strip() if cfg.key else ""
        if (
            not cfg.model
            or not key
            or len(key) > 1024
            or not key.isascii()
            or not key.isprintable()
            or " " in key
        ):
            raise ValueError("请填写模型名称和有效的 API 密钥")
        SESSIONS[user] = Connection(
            cfg.provider, cfg.model, PROVIDERS[cfg.provider], key
        )


def status(user):
    conn = SESSIONS.get(user)
    server = server_connection()
    return {
        "provider": conn.provider if conn else "off",
        "model": conn.model if conn else "",
        "configured": bool(conn),
        "serverModel": server.model if server else None,
        "host": urlsplit(conn.url).hostname if conn else None,
    }


def connection(user):
    if not (conn := SESSIONS.get(user)):
        raise ValueError("请在模型设置中启用模型，本次未调用外部服务")
    return conn


def complete(conn, messages, tools=None):
    payload = {"model": conn.model, "messages": messages, "stream": False}
    if tools:
        payload["tools"] = tools
    headers = {"Authorization": "Bearer " + conn.key} if conn.key else {}
    try:
        with httpx.stream(
            "POST",
            conn.url + "/chat/completions",
            headers=headers,
            json=payload,
            timeout=httpx.Timeout(60, connect=10),
            follow_redirects=False,
        ) as r:
            if not r.is_success:
                raise ValueError(
                    f"模型接口 HTTP {r.status_code}，请检查密钥、模型名、工具支持或额度"
                )
            buf = bytearray()
            for block in r.iter_bytes():
                buf.extend(block)
                if len(buf) > 1_000_000:
                    raise ValueError("模型回复过长")
        message = json.loads(buf)["choices"][0]["message"]
        content = message.get("content")
        if conn.key and conn.key in json.dumps(message, ensure_ascii=False):
            raise ValueError("模型返回了敏感信息，已拦截")
        if tools and message.get("tool_calls"):
            return message
        if not isinstance(content, str) or not content.strip() or len(content) > 12000:
            raise ValueError("模型未返回有效文本，请核对兼容接口")
        return content.strip()
    except (httpx.HTTPError, UnicodeError):
        raise ValueError("连接模型失败，请检查网络和服务端配置") from None
    except (json.JSONDecodeError, TypeError, IndexError, KeyError, AttributeError):
        raise ValueError("服务未返回兼容的 Chat Completions 结果") from None


class Decision(Input):
    action: paper.Action
    reason: str = Field(min_length=1, max_length=240)


def decide(conn, features):
    raw = complete(
        conn,
        [
            {
                "role": "system",
                "content": "你在匿名外汇历史模拟中决策。输入是截至当前的21个按时间升序的收益率百分数及交易参数。下一报价成交，再持有hold个报价间隔。stop和take按价格变动百分比，0为关闭。只输出 JSON 对象，action 只能为 long、short、flat（观望）之一，reason 是不超过80字的中文理由。禁止给出其他参数。",
            },
            {
                "role": "user",
                "content": json.dumps(features, ensure_ascii=False, allow_nan=False),
            },
        ],
    )
    try:
        decision = Decision.model_validate_json(
            raw.removeprefix("```json").removesuffix("```").strip()
        )
    except ValidationError:
        raise ValueError("模型决策格式无效，未成交，当前轮次保持不变") from None
    return decision.action, decision.reason


class Question(paper.Pair):
    language: Literal["zh", "en"] = "zh"
    scenario: spot.Settings | None = None
    snapshot: int = Field(gt=0)
    prompt: str = Field(min_length=1, max_length=1800)
    topic: Literal["market", "spot", "bonds"] = "market"
    term: int = Field(default=30, ge=1, le=365, strict=True)
    spread: float = Field(default=5, ge=0, le=500)
    tools: bool = False
    follow: int | None = None


def research_data(m, q):
    if q.scenario and q.topic != "spot":
        raise ValueError("仅即期套息支持回测参数")
    data = {"快照": m["id"], "采集日": m["asof"][:10]}
    if q.topic == "bonds":
        for k in ("cn", "cdb", "us"):
            series = m.get("series", {}).get(k, {})
            if series:
                day = max(series)
                data[{"cn": "国债", "cdb": "国开债", "us": "美债"}[k]] = {
                    "日期": day,
                    "期限年": m["tenors"],
                    "收益率%": series[day],
                }
        credit = m.get("credit", {})
        series = credit.get("series", {})
        for grade in ("AAA", "AA+", "AA", "AA−", "A+", "A"):
            common = sorted(set(series.get("国债", {})) & set(series.get(grade, {})))
            if common:
                d = common[-1]
                data[grade + "企业债"] = {
                    "日期": d,
                    "期限年": credit["tenors"],
                    "对国债利差bp": [
                        round(100 * (a - b), 2)
                        for a, b in zip(
                            series[grade][d], series["国债"][d], strict=True
                        )
                    ],
                }
        data.update(rate_data.advisor_data(m))
        return data
    prices = paper.quotes(m, q.model_dump())
    if not prices:
        raise ValueError("当前快照没有这组汇率")
    days = list(prices)
    d = days[-1]
    data.update({"报价": q.target + "/" + q.origin, "报价日": d, "参考价": prices[d]})
    data["报价距采集日天数"] = (
        date.fromisoformat(data["采集日"]) - date.fromisoformat(d)
    ).days
    sources = m.get("onshore", {}).get("reports", {})
    data["参考价来源"] = {
        c: sources.get("h10" if c == "CNY" else c, {}).get("state", "未知")
        for c in (q.origin, q.target)
        if c != "USD"
    }
    for n in (1, 5, 21):
        if len(days) > n:
            data[f"较{days[-1 - n]}变动%"] = round(
                100 * (prices[d] / prices[days[-1 - n]] - 1), 4
            )
    for c in (q.origin, q.target):
        b = m.get("benchmarks", {})
        report = b.get("reports", {}).get(c)
        if report and report["count"]:
            data[report["name"]] = {
                "日期": report["last"],
                "年率%": b["series"][c][report["last"]],
                "状态": report["state"],
            }
    if q.topic == "spot":
        if q.scenario:
            cfg = q.scenario
            if (
                (cfg.origin, cfg.target) != (q.origin, q.target)
                or cfg.source == "csv"
                or any((cfg.local_csv, cfg.target_csv, cfg.usd_csv, cfg.quotes))
            ):
                raise ValueError("仅支持同方向、无上传文件的快照回测")
            data["当前即期回测"] = simulate(m, q, cfg.term, cfg.spread)
        else:
            data["基准利率模拟"] = simulate(m, q, q.term, q.spread)
    return data


def simulate(m, q, term, spread):
    cfg = (
        q.scenario.model_copy(update={"term": term, "spread": spread})
        if q.scenario
        else spot.Settings(
            origin=q.origin,
            target=q.target,
            mode="benchmark",
            local_mode="benchmark",
            term=term,
            spread=spread,
            principal=100000,
            fee=0,
        )
    )
    result = spot.simulate(
        cfg, m, date.fromisoformat(m.get("market_asof", m["asof"])[:10])
    )
    stats = result["stats"]
    return {
        "原币": q.origin,
        "换入": q.target,
        "原币投入": result["invested"],
        "原币收益": result["localName"],
        "换入收益": result["foreignName"] or result["kind"],
        "参数": cfg.model_dump(
            mode="json", exclude={"quotes", "local_csv", "usd_csv", "target_csv"}
        ),
        "持有天数": term,
        "单边点差bp": spread,
        "区间": [result["first"], result["last"]],
        "有效窗口": stats["count"],
        "排除与有效": stats["counts"],
        "盈利比例%" if cfg.funding == "loan" else "跑赢原币比例%": stats["winRate"],
        "平均差额": stats["mean"],
        "差额中位数": stats["median"],
    }


TOOL = {
    "type": "function",
    "function": {
        "name": "compare_term",
        "description": "在相同参数、相同快照下重新计算另一个持有期限和单边点差，银行牌价已含点差",
        "parameters": {
            "type": "object",
            "properties": {
                "term": {"type": "integer", "minimum": 1, "maximum": 365},
                "spread": {"type": "number", "minimum": 0, "maximum": 500},
            },
            "required": ["term", "spread"],
            "additionalProperties": False,
        },
    },
}


class Comparison(Input):
    term: int = Field(strict=True, ge=1, le=365)
    spread: float = Field(ge=0, le=500)


def answer(conn, m, q, context):
    facts = research_data(m, q)
    language = "英文" if q.language == "en" else "中文"
    messages = [
        {
            "role": "system",
            "content": f"你是衡川金融研究助手。只用提供的计算和证据，用{language}回答。列明观察日期、依据、风险、待验证假设。区分政策利率与可得收益，指出过期或缺失。窗口重叠，历史表现不代表未来。无法获得的数字说不清楚，不编造实时消息或执行交易。工具最多调用一次。",
        },
        *context,
        {
            "role": "user",
            "content": json.dumps(
                {"问题": q.prompt, "本轮系统证据": facts},
                ensure_ascii=False,
                allow_nan=False,
            ),
        },
    ]
    result = complete(conn, messages, [TOOL] if q.topic == "spot" and q.tools else None)
    if isinstance(result, dict):
        try:
            (call,) = result["tool_calls"]
            fn = call["function"]
            if fn["name"] != "compare_term" or not isinstance(call["id"], str):
                raise ValueError
            params = Comparison.model_validate_json(fn["arguments"])
        except (TypeError, KeyError, ValueError):
            raise ValueError(
                "仅支持单次限定参数的期限比较，请关闭工具或重新提问"
            ) from None
        facts["追加期限比较"] = simulate(m, q, params.term, params.spread)
        messages.extend(
            [
                {"role": "assistant", "content": None, "tool_calls": [call]},
                {
                    "role": "tool",
                    "tool_call_id": call["id"],
                    "content": json.dumps(facts["追加期限比较"], ensure_ascii=False),
                },
            ]
        )
        result = complete(conn, messages)
    return result, facts
