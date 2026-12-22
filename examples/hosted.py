"""Shared decision function for the two SDK examples. No third-party imports."""

EVERY = 1
FEATURES = [("momentum", 5, 0)]


def score(symbol, prices, parameters, model):
    if len(prices) < 6 or None in prices:
        return None
    momentum = prices[-1] / prices[-6] - 1
    return {symbol: parameters["allocation"]} if momentum > model["threshold"] else {}


def on_close(ctx):
    return score(ctx.symbol, ctx.history(ctx.symbol, 6, "total"), ctx.params, ctx.model)
