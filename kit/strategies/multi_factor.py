FEATURES = [("momentum", 20, 0), ("relative", 20, 0), ("vol", 20, 0)]
EVERY = 10


def on_close(ctx):
    if None in ctx.x:
        return None
    trend, relative, volatility = ctx.x
    score = (trend + relative) / max(volatility, 0.01)
    return {ctx.symbol: 0.75} if score > 0 else {ctx.benchmark: 0.5}
