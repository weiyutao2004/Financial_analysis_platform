from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from . import benchmarks, credit, local_funds, onshore, quality, rate_jobs, store
from .market import refresh
from .research import refresh_research


class SourcesUnavailable(RuntimeError):
    """A complete outage must not advance paper valuations or a daily cursor."""


def publish(data, old):
    if not any(
        r.get("count") and not r.get("error") and r.get("state") != "历史档案"
        for group in quality.GROUPS
        if group != "rates"
        for r in (data if group == "market" else data.get(group, {}))
        .get("reports", {})
        .values()
    ):
        raise SourcesUnavailable("所有可更新来源均未取得数据，已保留原快照")
    return store.save_market(data, expected=(old or {}).get("id", 0))


def sync():
    old = store.market() or {}
    data = refresh(old)
    today = datetime.fromisoformat(data["asof"]).date()
    with ThreadPoolExecutor(3) as pool:
        extra = pool.submit(rate_jobs.daily, old, today)
        rates = pool.submit(benchmarks.refresh, old.get("benchmarks"), today)
        curves = pool.submit(credit.refresh, old.get("credit"), today)
        data["research"] = refresh_research(old.get("research"), today)
        local_funds.load(store.root / "data" / "funds", data["research"], today)
        data["onshore"] = onshore.refresh(
            old.get("onshore"), data["research"]["funds"], today
        )
        data["rates"] = extra.result()
        data["credit"] = curves.result()
        data["benchmarks"] = rates.result()
    data["checks"].extend(credit.benchmarks(data))
    try:
        result = publish(data, old)
    except (SourcesUnavailable, store.ChangedSnapshot) as exc:
        rate_jobs.finish(old.get("id", 0), str(exc))
        raise
    rate_jobs.finish(result["id"])
    return result


if __name__ == "__main__":
    store.initialize()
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
    for k, r in market["rates"]["reports"].items():
        print(k, r["source"], r["state"], r["last"], r["count"], r["gaps"], r["error"])
    print("外汇历史", len(market["history"]), market["checks"])
    if not all(
        market["reports"][k]["state"] == "已校验"
        for k in ("cn", "us", "cdb", "zero", "fx")
    ):
        raise SystemExit(1)
