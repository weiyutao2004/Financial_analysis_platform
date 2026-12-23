FEATURES = [("momentum", 20, 0)]
EVERY = 5


def on_close(ctx):
    momentum = ctx.x[0]
    if momentum is None:
        return None
    return {ctx.symbol: 0.6} if momentum > 0 else {}
