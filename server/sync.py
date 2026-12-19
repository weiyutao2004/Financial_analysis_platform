from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from . import benchmarks, credit, local_funds, onshore, store
from .market import refresh
from .research import refresh_research


def sync():
    old = store.market() or {}
    data = refresh(old)
    today = datetime.fromisoformat(data["asof"]).date()
    with ThreadPoolExecutor(2) as pool:
        rates = pool.submit(benchmarks.refresh, old.get("benchmarks"), today)
        curves = pool.submit(credit.refresh, old.get("credit"), today)
        data["research"] = refresh_research(old.get("research"), today)
        local_funds.load(store.root / "data" / "funds", data["research"], today)
        data["onshore"] = onshore.refresh(
            old.get("onshore"), data["research"]["funds"], today
        )
        data["credit"] = curves.result()
        data["benchmarks"] = rates.result()
    data["checks"].extend(credit.benchmarks(data))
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
    for k, r in market["credit"]["reports"].items():
        print(k, r["state"], r["first"], r["last"], r["count"], r["error"])
    for k, r in market["benchmarks"]["reports"].items():
        print(k, r["name"], r["state"], r["first"], r["last"], r["count"], r["error"])
    print("外汇历史", len(market["history"]), market["checks"])
    if not all(
        market["reports"][k]["state"] == "已校验"
        for k in ("cn", "us", "cdb", "zero", "fx")
    ):
        raise SystemExit(1)
