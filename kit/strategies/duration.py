"""Use the change in yesterday's 10Y sovereign yield, measured in basis points."""

FEATURES = [("G10_d", 5, 1)]
EVERY = 1


def on_close(ctx):
    change_bp = ctx.x[0]
    if change_bp is None:
        return ctx.skip("Missing rate")
    return {ctx.symbol: 0.65} if change_bp < -3 else {ctx.benchmark: 0.4}
