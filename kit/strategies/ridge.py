"""Paste this entire file into the web editor. Parameters are optional."""

FEATURES = [("momentum", 10, 0), ("relative", 10, 0), ("vol", 5, 0)]
HORIZON = 5
EVERY = 5
TARGET = "excess"


def train(ctx):
    x, y = ctx.samples()
    print("Training rows", len(y))
    return ctx.ridge(x, y, alpha=ctx.params.get("alpha", 1.0))


def on_close(ctx):
    if None in ctx.x:
        return ctx.skip("Warmup")
    score = ctx.predict()
    print(ctx.day, score)
    return ctx.weights(
        {ctx.symbol: ctx.params.get("weight", 0.7) if score > 0 else 0.2}
    )
