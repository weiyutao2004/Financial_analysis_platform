"""Train-only pipelines and frozen holdout evaluation for ETF experiments."""

import hashlib
import json
import math
from statistics import mean

import numpy as np
from scipy.stats import rankdata
from sklearn import __version__ as sklearn_version
from sklearn.ensemble import RandomForestClassifier, RandomForestRegressor
from sklearn.linear_model import (
    ElasticNet,
    Lasso,
    LinearRegression,
    LogisticRegression,
    Ridge,
)
from sklearn.metrics import roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from .etf_backtest import Ledger, Strategy, perf
from .etf_features import features, samples


def digest(obj):
    return hashlib.sha256(
        json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    ).hexdigest()


def candidates(cfg):
    for model in cfg.models:
        tree = model in ("forest", "lightgbm")
        options = [cfg.depth if tree else cfg.alpha]
        if cfg.grid and model != "linear":
            options += (
                [max(1, cfg.depth - 1), min(10, cfg.depth + 1)]
                if tree
                else [cfg.alpha * 0.1, cfg.alpha * 10]
            )
        for number in dict.fromkeys(options):
            yield {
                "model": model,
                "depth": int(number) if tree else cfg.depth,
                "alpha": cfg.alpha if tree else number,
            }


def fit(cfg, spec, rows):
    if len(rows) < 20:
        raise ValueError("训练集不足 20 个有效样本")
    x = np.asarray([row["x"] for row in rows], dtype=float)
    y = np.asarray([row["y"] for row in rows])
    if cfg.classification and len(set(y)) < 2:
        raise ValueError("训练集只有一种类别")
    a = spec["alpha"]
    name = spec["model"]
    if name in ("lightgbm", "forest"):
        if name == "lightgbm":
            from lightgbm import LGBMClassifier, LGBMRegressor

            cls = LGBMClassifier if cfg.classification else LGBMRegressor
            params = {
                "verbosity": -1,
                "min_child_samples": 8,
                "num_leaves": min(31, 2 ** spec["depth"]),
            }
        else:
            cls = (
                RandomForestClassifier if cfg.classification else RandomForestRegressor
            )
            params = {"min_samples_leaf": 5}
        estimator = cls(
            n_estimators=cfg.trees,
            max_depth=spec["depth"],
            random_state=cfg.seed,
            n_jobs=1,
            **params,
        )
    else:
        estimator = {
            "linear": LinearRegression(),
            "ridge": Ridge(alpha=a),
            "lasso": Lasso(alpha=a / 10000, max_iter=5000),
            "elastic": ElasticNet(alpha=a / 10000, max_iter=5000),
            "logistic": LogisticRegression(
                C=1 / a, max_iter=1000, random_state=cfg.seed
            ),
        }[name]
    pipeline = make_pipeline(StandardScaler(), estimator)
    pipeline.fit(x, y)
    weights = (
        estimator.feature_importances_
        if hasattr(estimator, "feature_importances_")
        else estimator.coef_
    )
    info = {
        "n": len(rows),
        "first": rows[0]["d"],
        "last": rows[-1]["d"],
        "mature": rows[-1]["mature"],
        "weights": np.ravel(weights).tolist(),
        "center": pipeline[0].mean_.tolist(),
        "scale": pipeline[0].scale_.tolist(),
        "trainHash": digest(rows),
        "sklearn": sklearn_version,
    }
    if name == "lightgbm":
        from lightgbm import __version__

        info["lightgbm"] = __version__
    return pipeline, info


def predict(cfg, pipeline, rows):
    # Feature availability alone determines whether a prediction can be made.
    # Unknown outcomes must never remove a signal or change its trading date.
    dates = [r for r in rows if None not in r["x"]]
    if not dates:
        return {}
    x = np.asarray([r["x"] for r in dates])
    pred = (
        pipeline.predict_proba(x)[:, 1] if cfg.classification else pipeline.predict(x)
    )
    return {r["d"]: float(v) for r, v in zip(dates, pred, strict=True)}


def scores(cfg, rows, pred):
    pairs = [
        (r["y"], pred[r["d"]]) for r in rows if r["y"] is not None and r["d"] in pred
    ]
    if len(pairs) < 2:
        return None
    y, v = np.asarray(pairs).T
    result = {"n": len(y), "loss": float(np.mean((v - y) ** 2))}
    if cfg.classification:
        result.update(
            hit=float(((v >= 0.5) == y).mean()),
            baseline=float(max(y.mean(), 1 - y.mean())),
            auc=float(roc_auc_score(y, v)) if len(set(y)) > 1 else None,
            calibration=[
                {
                    "n": len(y[mask]),
                    "prob": float(v[mask].mean()),
                    "actual": float(y[mask].mean()),
                }
                for j in range(5)
                if (mask := (np.minimum(4, (v * 5).astype(int)) == j)).any()
            ],
        )
    else:
        result.update(
            mae=float(np.abs(v - y).mean()),
            rmse=math.sqrt(result["loss"]),
            r2=float(1 - result["loss"] / y.var()) if y.var() > 1e-20 else None,
            rankIC=float(np.corrcoef(rankdata(y), rankdata(v))[0, 1])
            if y.std() > 1e-12 and v.std() > 1e-12
            else None,
        )
    return result


def training(cfg, rows, spec, cancel):
    valid = [r for r in rows if r["y"] is not None]
    rolling = cfg.mode == "rolling"

    def tail(rs):
        return rs[-cfg.width :] if rolling else rs

    folds = []
    if cfg.mode != "fixed":
        # Expanding / trailing windows never ingest validation or test labels.
        stride = max(20, cfg.horizon + cfg.embargo + 4, len(rows) // 6)
        for start in range(max(30, len(rows) // 3), len(rows), stride):
            cancel()
            when = rows[start]["d"]
            train = tail([r for r in valid if r["mature"] < when])
            if len(train) < 20 or (
                cfg.classification and len({r["y"] for r in train}) < 2
            ):
                continue
            window = rows[start : start + stride]
            block = [r for r in window if r.get("mature", "9999") <= window[-1]["d"]]
            if len(block) < 2:
                continue
            pipeline, info = fit(cfg, spec, train)
            score = scores(cfg, block, predict(cfg, pipeline, block))
            if score:
                folds.append(
                    {
                        "start": when,
                        "end": window[-1]["d"],
                        "first": info["first"],
                        "mature": info["mature"],
                        "n": len(train),
                        "loss": score["loss"],
                    }
                )
    final, info = fit(cfg, spec, tail(valid))
    return final, info, folds


def allocation(cfg, score):
    return {
        (cfg.symbol if score > cfg.threshold else cfg.benchmark): cfg.allocation / 100
    }


def evaluate(cfg, p, rows, pred, multiplier=1, reference=False):
    # Reuse the original accounting engine and fee model, not label returns.
    args = {
        k: getattr(cfg, k)
        for k in ("lot", "capital", "participation", "benchmark", "versions")
    }
    for k in ("slippage", "spreadCost", "commission", "minimum"):
        args[k] = getattr(cfg, k) * multiplier
    terms = Strategy.model_construct(**args)
    ledger = Ledger(terms, [cfg.symbol, cfg.benchmark])
    prior = {}
    equity = []
    days = []
    for i, r in enumerate(rows):
        d = r["d"]
        today = {c: p.raw(c, d) for c in ledger.positions}
        if any(not b or b.get("proxy") or (i and b["flags"]) for b in today.values()):
            return {"blocked": d, "equity": equity, "orders": ledger.orders}
        ledger.open(d, today, prior)
        if reference == "fixed":
            if i % cfg.frequency == 0:
                ledger.pending = (d, {cfg.symbol: cfg.allocation / 100})
        elif reference:
            if not i:
                ledger.pending = (d, {cfg.benchmark: 1})
        elif i % cfg.frequency == 0 and d in pred:
            ledger.pending = (d, allocation(cfg, pred[d]))
        prior = today
        days.append(d)
        equity.append(ledger.nav)
    if len(days) < 2:
        return {"blocked": "样本不足", "equity": equity, "orders": []}
    return {
        "stats": perf(equity, cfg.capital, days),
        "cost": ledger.fees + ledger.impact,
        "turnover": ledger.traded / mean(equity),
        "orders": ledger.orders,
        "equity": equity,
        "income": ledger.income,
    }


def preview(cfg, p):
    result = {
        k: samples(p, cfg, k, counts_only=True)[1]
        for k in ("train", "validation", "test")
    }
    return {
        "counts": result,
        "features": [f.name for f in cfg.factors],
        "ready": result["train"]["valid"] >= 20
        and all(result[k]["valid"] >= 2 for k in ("validation", "test")),
    }


def experiment(cfg, p, cancel=lambda: None, locked=None):
    train, train_count = samples(p, cfg, "train")
    part = "test" if locked else "validation"
    rows, counts = samples(p, cfg, part)
    if counts["valid"] < 2:
        raise ValueError("评估区间有效标签不足")
    ranking = []
    best = None
    for spec in [locked["spec"]] if locked else candidates(cfg):
        cancel()
        pipeline, info, folds = training(cfg, train, spec, cancel)
        if locked and digest(info) != digest(locked["fit"]):
            raise ValueError("训练指纹已变化，请新建实验")
        pred = predict(cfg, pipeline, rows)
        score = scores(cfg, rows, pred)
        if score is None:
            raise ValueError("评估样本不足")
        portfolio = evaluate(cfg, p, rows, pred)
        entry = {
            "spec": spec,
            "score": score,
            "gain": portfolio.get("stats", {}).get("gain"),
            "dd": portfolio.get("stats", {}).get("dd"),
        }
        ranking.append(entry)
        if best is None or score["loss"] < best["score"]["loss"]:
            best = {
                **entry,
                "fit": info,
                "folds": folds,
                "strategy": portfolio,
                "predictions": [
                    {
                        "d": r["d"],
                        "prediction": pred.get(r["d"]),
                        "actual": r["y"],
                        "exit": r["exit"],
                    }
                    for r in rows
                ],
                "double": evaluate(cfg, p, rows, pred, 2).get("stats"),
            }
    return {
        **best,
        "candidates": sorted(ranking, key=lambda v: v["score"]["loss"]),
        "fixed": evaluate(cfg, p, rows, {}, reference="fixed"),
        "benchmark": evaluate(cfg, p, rows, {}, reference=True),
        "counts": counts,
        "trainCount": train_count,
    }


def latest(cfg, p, locked, i, frozen=None):
    train, _ = samples(frozen or p, cfg, "train")
    rows = [r for r in train if r["y"] is not None]
    model, meta = fit(
        cfg, locked["spec"], rows[-cfg.width :] if cfg.mode == "rolling" else rows
    )
    if digest(meta) != digest(locked["fit"]):
        raise ValueError("训练指纹变化")
    d = p.days[i]
    x = features(p, cfg, i)
    if None in x:
        raise ValueError("当日因子不完整")
    score = predict(cfg, model, [{"d": d, "x": x}])[d]
    return {"day": d, "score": score, "target": allocation(cfg, score), "features": x}
