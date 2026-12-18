from . import store
from .market import refresh


def sync():
    data = refresh(store.market())
    return store.save_market(data)


if __name__ == "__main__":
    store.schema.create_all(store.engine)
    market = sync()
    for k, r in market["reports"].items():
        print(k, r["name"], r["state"], r["last"], r["count"], r.get("error", ""))
    print("外汇历史", len(market["history"]), market["checks"])
    if not all(
        market["reports"][k]["state"] == "已校验"
        for k in ("cn", "us", "cdb", "zero", "fx")
    ):
        raise SystemExit(1)
