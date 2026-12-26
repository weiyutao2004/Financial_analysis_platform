"""Evaluate freshness without modifying the observations or stored provenance."""

from datetime import date

from . import benchmarks, onshore, research

GROUPS = ("market", "onshore", "benchmarks", "credit", "research", "rates")


def limit(group, key):
    if group == "research" and key in research.ARCHIVE_HASH:
        return None
    if group == "rates":
        return 35 if key.startswith("LPR") else 6
    if group == "market" and key == "monthly":
        return 70
    if group == "onshore" and key in onshore.KEYS:
        return 12
    return {"credit": 6, "benchmarks": benchmarks.MAX_AGE}.get(group, 5)


def audit(data, today):
    issues = []
    rows = {}
    for group in GROUPS:
        source = data if group == "market" else data.get(group) or {}
        for key, report in source.get("reports", {}).items():
            code = f"{group}.{key}"
            last = report.get("last")
            budget = (
                report.get("limit", limit(group, key))
                if group == "rates"
                else limit(group, key)
            )
            try:
                age = (today - date.fromisoformat(last)).days
            except (TypeError, ValueError):
                age = None
            status = report.get("state")
            if group == "rates" and status in ("未启用", "尚未首次同步"):
                pass
            elif age is None or not report.get("count"):
                status = "不可用"
            elif age < 0:
                status = "日期异常"
            elif status == "人工修订":
                pass
            elif report.get("error"):
                status = "缓存"
            elif budget is None:
                status = "历史档案"
            elif report.get("conflicts") or report.get("missingYears"):
                status = "待核对"
            elif age > budget:
                status = "已过期"
            if status not in ("已校验", "格式通过", "历史档案", "未启用"):
                issues.append(code)
            rows[code] = {"age": age, "limit": budget, "status": status}
    checks = [c["name"] for c in data.get("checks", []) if not c.get("ok")]
    return {"asof": str(today), "rows": rows, "issues": issues, "checks": checks}
