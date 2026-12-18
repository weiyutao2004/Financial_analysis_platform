from datetime import date
from math import isfinite
from statistics import mean
from threading import RLock
from typing import Literal

import QuantLib as ql
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .market import TENORS

# Keep QuantLib object construction and valuation together. Do not mutate Settings.
pricing_lock = RLock()
NAMES = {"cn": "国债", "cdb": "国开债", "us": "美债"}


class Input(BaseModel):
    model_config = ConfigDict(
        extra="forbid", allow_inf_nan=False, str_strip_whitespace=True
    )


class Bond(Input):
    code: str = Field(
        min_length=1,
        max_length=48,
        pattern=r"^[A-Za-z0-9一-龥][A-Za-z0-9一-龥 ._()-]*$",
    )
    source: Literal["model", "manual", "file"] = "manual"
    market: Literal["cn", "cdb", "us"]
    settle: date
    maturity: date
    coupon: float = Field(ge=0, le=50)
    frequency: Literal[1, 2]
    ytm: float | None = Field(default=None, ge=-10, le=60)
    clean: float | None = Field(default=None, gt=0, le=500)
    face: float = Field(default=0, ge=0, le=1e13)

    @model_validator(mode="after")
    def valid(self):
        if (self.ytm is None) == (self.clean is None):
            raise ValueError("净价与收益率必须且只能填写一项")
        if (
            not (date(1905, 1, 1) <= self.settle < self.maturity <= date(2198, 12, 31))
            or (self.maturity - self.settle).days > 36525
        ):
            raise ValueError("请检查结算日和到期日，剩余期限须在 100 年以内")
        return self


class Book(Input):
    version: int = Field(ge=0)
    bonds: list[Bond] = Field(max_length=500)

    @model_validator(mode="after")
    def unique(self):
        if len({b.code for b in self.bonds}) != len(self.bonds):
            raise ValueError("债券代码重复")
        if len({b.settle for b in self.bonds if b.face}) > 1:
            raise ValueError("组合持仓需使用同一结算日")
        return self


def model_bonds(market):
    rows = []
    for key, name in NAMES.items():
        series = market["series"][key]
        if not series:
            continue
        day = max(series)
        start = date.fromisoformat(day)
        for t, y in zip(TENORS, series[day]):
            try:
                end = start.replace(year=start.year + t)
            except ValueError:
                end = start.replace(year=start.year + t, day=28)
            rows.append(
                Bond(
                    code=f"{name} {t}Y",
                    source="model",
                    market=key,
                    settle=start,
                    maturity=end,
                    coupon=round(y * 4) / 4 if y > 0 else 0,
                    frequency=2 if key == "us" or t > 10 else 1,
                    ytm=y,
                )
            )
    return rows


def price(item: Bond, shock=20):
    with pricing_lock:
        settle = ql.Date.from_date(item.settle)
        maturity = ql.Date.from_date(item.maturity)
        period = ql.Period(12 // item.frequency, ql.Months)
        # Assume a regular coupon period extending backwards from redemption.
        periods = 1
        start = maturity - period
        while start > settle:
            periods += 1
            start = maturity - periods * period
        schedule = ql.Schedule(
            start,
            maturity,
            period,
            ql.NullCalendar(),
            ql.Unadjusted,
            ql.Unadjusted,
            ql.DateGeneration.Backward,
            False,
        )
        dc = ql.ActualActual(ql.ActualActual.ISMA, schedule)
        bond = ql.FixedRateBond(0, 100, schedule, [item.coupon / 100], dc)
        funcs = ql.BondFunctions
        conventions = (dc, ql.Compounded, item.frequency)
        if item.clean is not None:
            y = funcs.bondYield(
                bond,
                ql.BondPrice(item.clean, ql.BondPrice.Clean),
                *conventions,
                settle,
                1e-12,
                200,
            )
        else:
            y = item.ytm / 100
        if not isfinite(y) or not -0.1 <= y <= 0.60:
            raise ValueError("收益率超出模型范围")

        def value(bp):
            return funcs.cleanPrice(bond, y + bp / 10000, *conventions, settle)

        net = value(0)
        accrued = bond.accruedAmount(settle)
        cash = {}
        for payment in bond.cashflows():
            if payment.date() > settle:
                day = payment.date().ISO()
                cash[day] = cash.get(day, 0) + payment.amount()
        return dict(
            **item.model_dump(mode="json", exclude={"clean", "ytm"}),
            ytm=y * 100,
            clean=net,
            dirty=net + accrued,
            accrued=accrued,
            years=ql.ActualActual(ql.ActualActual.ISMA, schedule).yearFraction(
                settle, maturity
            ),
            duration=funcs.duration(
                bond, y, *conventions, ql.Duration.Modified, settle
            ),
            convexity=funcs.convexity(bond, y, *conventions, settle),
            dv01=(value(-1) - value(1)) / 2 * 10000,
            shockPnl=(value(shock) - net) * item.face / 100,
            cashflows=cash,
        )


def analyze(bonds, shock):
    results = []
    totals = {}
    for b in bonds:
        row = price(b, shock)
        results.append(row)
        if not b.face:
            continue
        curr = "USD" if b.market == "us" else "CNY"
        stats = totals.setdefault(
            curr,
            {"marketValue": 0, "dv01": 0, "pnl": 0, "duration": 0, "cashflows": {}},
        )
        mv = row["dirty"] * b.face / 100
        stats["marketValue"] += mv
        stats["duration"] += mv * row["duration"]
        stats["dv01"] += row["dv01"] * b.face / 1e6
        stats["pnl"] += row["shockPnl"]
        for d, v in row["cashflows"].items():
            stats["cashflows"][d] = stats["cashflows"].get(d, 0) + b.face * v / 100
    for stats in totals.values():
        stats["duration"] /= stats["marketValue"]
    return {"rows": results, "totals": totals}


class Carry(Input):
    spot: float = Field(gt=0.001, le=1000)
    forward: float = Field(gt=0.001, le=1000)
    asset: float = Field(gt=-100, le=100)
    funding: float = Field(gt=-100, le=100)
    cost: float = Field(ge=0, le=10000)
    move: float = Field(gt=-100, le=500)
    principal: float = Field(gt=0, le=1e13)


def carry(c, history):
    proceeds = 1 + c.asset / 100
    debt = 1 + c.funding / 100 + c.cost / 10000
    fwd_ratio = c.forward / c.spot

    def pnl(ratio, h):
        return (proceeds * ((1 - h) * ratio + h * fwd_ratio) - debt) * 100

    def scenario(move):
        return {
            "move": move,
            "end": c.spot * (1 + move / 100),
            "returns": [pnl(1 + move / 100, h) for h in (0, 0.5, 1)],
        }

    ordered = sorted(history)
    periods = []
    for i in range(3, len(ordered)):
        start, end = ordered[i - 3], ordered[i]
        if not 80 <= (date.fromisoformat(end) - date.fromisoformat(start)).days <= 100:
            continue
        ratio = history[end][0] / history[start][0]
        periods.append(
            {
                "start": start,
                "end": end,
                "move": (ratio - 1) * 100,
                "returns": [pnl(ratio, h) for h in (0, 0.5, 1)],
            }
        )
    return {
        "breakeven": c.spot * debt / proceeds,
        "buffer": (debt / proceeds - 1) * 100,
        "profit": pnl(1 + c.move / 100, 0) * c.principal / 100,
        "scenarios": [scenario(m) for m in sorted({-5, -2, -1, 0, 1, 2, 5, c.move})],
        "periods": periods,
        "winRate": mean(x["returns"][0] > 0 for x in periods) * 100
        if periods
        else None,
    }
