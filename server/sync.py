from datetime import datetime

from . import onshore, store
from .market import refresh
from .research import refresh_research


def sync():
    old = store.market() or {}
    data = refresh(old)
    data["research"] = refresh_research(
        old.get("research"), datetime.fromisoformat(data["asof"]).date()
    )
    data["onshore"] = onshore.refresh(
        old.get("onshore"),
        data["research"]["funds"],
        datetime.fromisoformat(data["asof"]).date(),
    )
    return store.save_market(data)


if __name__ == "__main__":
    store.schema.create_all(store.engine)
    market = sync()
    for k, r in market["reports"].items():
        print(k, r["name"], r["state"], r["last"], r["count"], r.get("error", ""))
    for k, r in market["research"]["reports"].items():
        print(k, r["state"], r["last"], r["count"], r["error"])
    for k, r in market["onshore"]["reports"].items():
        print(k, r["state"], r["first"], r["last"], r["count"], r["error"])
    print("外汇历史", len(market["history"]), market["checks"])
    if not all(
        market["reports"][k]["state"] == "已校验"
        for k in ("cn", "us", "cdb", "zero", "fx")
    ):
        raise SystemExit(1)
