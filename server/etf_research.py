"""Explanatory models only. No fitted full-sample value enters order generation."""

import math
from datetime import date
from typing import Literal

import numpy as np
from pydantic import Field
from scipy.stats import rankdata

from .analytics import Input

FACTORS = {
    "G1": ("cn", 1),
    "G3": ("cn", 3),
    "G5": ("cn", 5),
    "G10": ("cn", 10),
    "G30": ("cn", 30),
    "C1": ("cdb", 1),
    "C10": ("cdb", 10),
    "Slope": ("cn", 10),
    "AAA": ("AAA", 3),
    "AAA-G": ("AAA", 3),
    "AA-G": ("AA", 3),
}
Factor = Literal[
    "G1", "G3", "G5", "G10", "G30", "C1", "C10", "Slope", "AAA", "AAA-G", "AA-G"
]


class Selection(Input):
    versions: dict[str, int] = Field(min_length=1, max_length=8)
    snapshot: int | None = Field(None, ge=1, le=2147483647)
    start: date | None = None
    end: date | None = None


class Study(Selection):
    code: str
    factor: str = Field(max_length=12)
    window: int = Field(120, ge=20, le=1250)
    rolling: int = Field(30, ge=10, le=250)
    lag: int = Field(1, ge=1, le=20)
    method: Literal["Pearson", "Spearman"] = "Pearson"
    rate: Factor = "G10"
    shock: float = Field(25, ge=-500, le=500)
    spread: float = Field(20, ge=-500, le=500)
    holdings: dict[str, float] = Field(default_factory=dict, max_length=8)


def levels(market):
    result = {}
    for name, (source, term) in FACTORS.items():
        obj = market if source in ("cn", "cdb") else market.get("credit") or {}
        terms = obj.get("tenors", [])
        if term not in terms:
            continue
        subtract = "G1" if name == "Slope" else "G3" if name.endswith("-G") else None
        for day, row in obj.get("series", {}).get(source, {}).items():
            value = row[terms.index(term)]
            if value is None:
                continue
            if subtract:
                base = result.get(day, {}).get(subtract)
                if base is None:
                    continue
                value -= base
            result.setdefault(day, {})[name] = value
    return result


def scalar(x):
    return float(x) if math.isfinite(x) else None


def corr(x, y, spearman=False):
    if len(x) < 5:
        return None
    if spearman:
        x, y = rankdata(x), rankdata(y)
    x = x - x.mean()
    y = y - y.mean()
    denom = np.linalg.norm(x) * np.linalg.norm(y)
    return scalar((x @ y) / denom) if denom > 1e-15 else None


def fit(x, y):
    matrix = np.column_stack((np.ones(len(y)), x))
    if len(y) < 20 or np.linalg.matrix_rank(matrix) != matrix.shape[1]:
        return None
    coef = np.linalg.lstsq(matrix, y, rcond=None)[0]
    var = np.sum((y - y.mean()) ** 2)
    return {
        "beta": coef[1:].tolist(),
        "intercept": float(coef[0]),
        "r2": scalar(1 - np.sum((matrix @ coef - y) ** 2) / var) if var else None,
        "n": len(y),
    }


def study(cfg, books, calendar, curves):
    code = cfg.code
    key = cfg.factor
    if (
        code not in books
        or key not in [*FACTORS, *books]
        or cfg.rate.endswith("-G")
        or cfg.rate == "Slope"
    ):
        raise ValueError("请检查分析标的及利率因子")
    first, last = min(books[code]), max(books[code])
    dates = [d for d in calendar if first <= d <= last]
    dates = dates[-cfg.window - cfg.lag - 1 :]
    if len(dates) < 12:
        raise ValueError("历史样本不足")

    def series(k):
        a = np.full(len(dates), np.nan)
        for i, d in enumerate(dates[1:], 1):
            p = dates[i - 1]
            if k in books:
                r = books[k].get(d)
                if r and p in books[k] and r["ret"] is not None:
                    a[i] = r["ret"] * 10000
            elif k in curves.get(p, {}) and k in curves.get(d, {}):
                a[i] = (curves[d][k] - curves[p][k]) * 100
        return a

    labels = [*books, *FACTORS]
    raw = {k: series(k) for k in labels}
    offset = cfg.lag + 1
    values = {k: a[offset:] for k, a in raw.items()}
    dates = dates[offset:]
    y = values[code]
    x = values[key]
    prior = raw[key][1 : -cfg.lag]
    ok = np.isfinite(y + x + prior)
    if ok.sum() < 10:
        raise ValueError("共同观测不足 10 天，请更换对比项、曲线快照或日期")
    rank = cfg.method == "Spearman"
    points = [
        [d, float(i), float(j), float(k)]
        for d, i, j, k in zip(dates, x, y, prior)
        if math.isfinite(i + j + k)
    ]
    rolling = []
    for i in range(len(y)):
        start = i + 1 - cfg.rolling
        rolling.append(
            corr(x[start : i + 1], y[start : i + 1], rank)
            if start >= 0 and np.isfinite(x[start : i + 1] + y[start : i + 1]).all()
            else None
        )

    def pair(a, b):
        good = np.isfinite(a + b)
        return [corr(a[good], b[good], rank), int(good.sum())]

    heat = [[pair(values[a], values[b]) for b in labels] for a in labels]
    risk = []
    for c in books:
        a, b, r = values[cfg.rate], values["AAA-G"], values[c]
        mask = np.isfinite(a + b + r)
        model = fit(np.column_stack((a[mask], b[mask])), r[mask])
        if not model:
            risk.append({"code": c})
            continue
        rate, spread = model["beta"]
        amount = cfg.holdings.get(c, 0)
        if not 0 <= amount <= 1e10:
            raise ValueError("持仓金额无效")
        risk.append(
            {
                "code": c,
                "amount": amount,
                "model": model,
                "dv01": -amount * rate / 1e4,
                "pnl": amount * (rate * cfg.shock + spread * cfg.spread) / 1e4,
            }
        )
    gov = np.column_stack([values[k] for k in ("G1", "G3", "G5", "G10", "G30")])
    gov = gov[np.isfinite(gov).all(axis=1)]
    pca = []
    if len(gov) >= 20 and np.var(gov, axis=0).sum() > 0:
        _, s, v = np.linalg.svd(gov - gov.mean(axis=0), full_matrices=False)
        pca = [
            {"share": float(q), "loadings": vector.tolist()}
            for q, vector in zip((s**2 / s.dot(s))[:3], v[:3])
        ]
    # VAR(1) in bp, no fitting across gaps.
    var = None
    mask = np.isfinite(x[:-1] + x[1:] + y[:-1] + y[1:])
    if mask.sum() >= 40:
        z = np.column_stack((x[:-1][mask], y[:-1][mask]))
        var = [fit(z, b[1:][mask]) for b in [x, y]]
    coin = None
    if key in books and key != code and len(y) >= 60 and np.isfinite(x + y).all():
        from statsmodels.tsa.stattools import coint

        a, b = [np.log([books[k][d]["total"] for d in dates]) for k in (code, key)]
        if np.std(a) > 1e-8 and np.std(b) > 1e-8 and abs(corr(a, b) or 0) < 0.999999:
            try:
                score, p, _ = coint(a, b, maxlag=2, autolag=None)
                if math.isfinite(score + p):
                    coin = {"score": float(score), "p": float(p)}
            except (ValueError, np.linalg.LinAlgError):
                pass
    return {
        "points": points,
        "dates": dates,
        "rolling": rolling,
        "heat": heat,
        "labels": labels,
        "now": corr(x[ok], y[ok], rank),
        "lag": corr(prior[ok], y[ok], rank),
        "linear": fit(x[ok], y[ok]),
        "risk": risk,
        "pca": pca,
        "var": var,
        "coin": coin,
        "flags": sum(
            bool(r["flags"])
            for rows in books.values()
            for d, r in rows.items()
            if dates[0] <= d <= dates[-1]
        ),
    }
