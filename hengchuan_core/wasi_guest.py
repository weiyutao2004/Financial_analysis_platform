"""WASI guest entry point. The local native adapter reuses its context and declarations."""

import json
import random
import sys
import traceback
from types import SimpleNamespace

output = sys.stdout
logs = []


def log(*args, **kwargs):
    if len(logs) < 8:
        logs.append(" ".join(map(str, args))[:250])


def emit(**values):
    output.write(
        json.dumps(dict(**values, logs=logs), ensure_ascii=False, allow_nan=False)
        + "\n"
    )
    output.flush()
    logs.clear()


def ridge(X, y, alpha=1.0):
    if len(X) < 2 or alpha <= 0:
        raise ValueError("训练样本不足或正则强度无效")
    n = len(X)
    cols = list(zip(*X))
    m = len(cols)
    center = [sum(c) / n for c in cols]
    scale = [
        (sum((t - u) ** 2 for t in c) / n) ** 0.5 or 1.0 for c, u in zip(cols, center)
    ]
    x = [[(v - u) / s for v in c] for c, u, s in zip(cols, center, scale)]

    def dot(a, b):
        return sum(u * v for u, v in zip(a, b))

    avg = sum(y) / n
    rows = [
        [dot(a, b) + (alpha if i == j else 0) for j, b in enumerate(x)]
        + [dot(a, [v - avg for v in y])]
        for i, a in enumerate(x)
    ]
    for i in range(m):
        rows[i] = [v / rows[i][i] for v in rows[i]]
        for j in range(m):
            if i != j:
                rows[j] = [v - rows[j][i] * t for v, t in zip(rows[j], rows[i])]
    return {
        "mean": center,
        "scale": scale,
        "intercept": avg,
        "coef": [r[-1] for r in rows],
    }


class Context(SimpleNamespace):
    log = staticmethod(log)
    ridge = staticmethod(ridge)

    def samples(self):
        return self.x, self.y

    def predict(self, values=None):
        m = self.model
        return m["intercept"] + sum(
            (v - u) / s * w
            for v, u, s, w in zip(
                values if values is not None else self.x,
                m["mean"],
                m["scale"],
                m["coef"],
                strict=True,
            )
        )

    def history(self, code, count=20, field="c"):
        return [r.get(field) if r else None for r in self.bars[code][-count:]]

    def curve(self, key, offset=0):
        if offset < 0 or offset >= len(self.curves):
            return None
        return self.curves[-offset - 1].get(key)

    def skip(self, reason=""):
        if reason:
            log(reason)

    def weights(self, targets):
        return targets


def declarations(env):
    return {
        "features": env.get("FEATURES", [["momentum", 20, 0]]),
        "every": env.get("EVERY", 5),
        "horizon": env.get("HORIZON", 5),
        "target": env.get("TARGET", "excess"),
        "train": "train" in env,
    }


def main():
    random.seed(42)
    first = json.loads(input())
    if first.get("check"):
        print("wasi-ready")
        return
    env = {"__name__": "strategy", "print": log}
    exec(compile(first["source"], "strategy.py", "exec"), env)  # noqa: S102 - WASI guest only
    fn = env["on_close"]
    emit(**declarations(env))
    for line in sys.stdin:
        value = json.loads(line)
        op = value.pop("op")
        ctx = Context(**value)
        if op == "train":
            emit(model=env["train"](ctx))
        else:
            emit(weights=fn(ctx))


if __name__ == "__main__":
    if sys.platform != "wasi":
        raise RuntimeError("WASI only")
    try:
        main()
    except Exception as e:  # noqa: BLE001 - serialize errors in guest code
        frames = [
            r.lineno
            for r in traceback.extract_tb(e.__traceback__)
            if r.filename == "strategy.py"
        ]
        emit(
            error=f"{type(e).__name__} line {getattr(e, 'lineno', None) or (frames[-1] if frames else '?')} · {str(e)[:300]}"
        )
