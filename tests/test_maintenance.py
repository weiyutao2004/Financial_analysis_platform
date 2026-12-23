"""Offline v20 contract, scheduler recovery, privacy and quality tests."""

import asyncio
from copy import deepcopy
from datetime import UTC, date, datetime, timedelta
from time import time
from types import SimpleNamespace

import httpx
import pytest
from starlette.websockets import WebSocketDisconnect
from test_minute import DAY, SYMBOL, T, raw, rows

from server import archive, home, oanda, replay
from server import maintenance as m

pytest_plugins = ("test_workspaces",)
BASE = "/api/admin/maintenance"
PAIR = m.Pair(symbol=SYMBOL, archive=True)
DAY2 = "2025-03-04"
NOW = T + 86400 + 3600


def five(seq):
    return [
        {
            **seq[i],
            **{
                s: [b["o"], b["h"], b["l"], b["c"]]
                for s in ("bid", "ask", "mid")
                for b in replay.group(seq[i : i + 5], "M5", s)
            },
        }
        for i in range(0, len(seq), 5)
    ]


def configured(**kwargs):
    return m.Schedule(enabled=True, pairs=[PAIR], lookback=1, weekly=0, **kwargs)


def worker(cfg=None):
    feed = SimpleNamespace(cfg=oanda.Settings("local-fixture"))
    w = m.Worker(feed, archive.Downloader())
    if cfg:
        w.configure(cfg)
    return w


async def discover(self):
    return {SYMBOL: {}}


def test_incremental_http_and_repeated_restart(site, monkeypatch):
    monkeypatch.setattr(oanda.Practice, "discover", discover)
    requests = []

    def transport(r):
        query = r.url.params
        assert r.method == "GET" and "count" not in query and query["price"] == "MBA"
        k = query["granularity"]
        start = int(oanda.timestamp(query["from"]).timestamp())
        end = int(oanda.timestamp(query["to"]).timestamp())
        requests.append((k, start, end))
        seq = rows(120)
        for item in seq:
            item["t"] += archive.midnight(query["from"][:10]) - T
        return httpx.Response(
            200,
            json={
                "instrument": SYMBOL,
                "granularity": k,
                "candles": [
                    raw(x)
                    for x in (seq if k == "M1" else five(seq))
                    if start <= x["t"] <= end
                ],
            },
        )

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(transport)
        ) as client:
            w = worker(configured())
            assert await w.tick(client, NOW)
            assert len(archive.read_day(SYMBOL, DAY2)) == 60
            assert requests[-1] == ("M1", NOW - 3600, NOW)
            # Reconstruct the process after every persisted unit of work.
            assert await worker().tick(client, NOW)
            assert await worker().tick(client, NOW)
            assert not await worker().tick(client, NOW)
            assert len(archive.read_day(SYMBOL, DAY)) == 120
            assert await worker().tick(client, NOW + 900)
            assert requests[-1] == ("M1", NOW - 120, NOW + 900)
            assert len(archive.read_day(SYMBOL, DAY2)) == 75
            assert not await worker().tick(client, NOW + 900)
            assert not archive.read_day("USD_JPY", DAY)

    asyncio.run(run())


def test_disconnect_retry_and_three_day_catchup(site, monkeypatch):
    monkeypatch.setattr(oanda.Practice, "discover", discover)
    offline = True

    async def fetch(api, s, day, granularity="M1", **kw):
        if offline:
            raise httpx.ConnectError("hidden")
        seq = rows(10)
        for r in seq:
            r["t"] += archive.midnight(day) - T
        return seq if granularity == "M1" else five(seq)

    monkeypatch.setattr(archive, "fetch", fetch)
    w = worker(configured())
    assert asyncio.run(w.tick(None, NOW))
    assert asyncio.run(w.tick(None, NOW))
    assert not asyncio.run(w.tick(None, NOW + 20))
    assert "hidden" not in str(m.read_plan())
    offline = False
    resumed = worker()
    assert asyncio.run(resumed.tick(None, NOW + 31))
    for _ in range(18):
        if not asyncio.run(resumed.tick(None, NOW + 3 * 86400)):
            break
    assert resumed.progress["daily:" + SYMBOL]["done"] == "2025-03-06"
    assert archive.catalog()[0]["days"] == 5
    assert not any(v["error"] for v in resumed.progress.values())


@pytest.mark.parametrize("repair", [True, False])
def test_restores_missing_minute_and_confirmed_revision(site, monkeypatch, repair):
    data = rows(15)
    local = deepcopy(data)
    local.pop(9)
    local[1]["mid"][3] += 0.001
    archive.save_day(SYMBOL, DAY, local)

    async def fetch(api, s, day, granularity="M1"):
        return data if granularity == "M1" else five(data)

    monkeypatch.setattr(archive, "fetch", fetch)
    result = asyncio.run(
        m.collect(None, m.Pair(symbol=SYMBOL, repair=repair), "audit", DAY, NOW)
    )
    assert result["checked"] == 3 and result["before"] == 2
    if repair:
        assert result["added"] == result["changed"] == 1 and not result["diff"]
        assert result["status"] == "repaired"
        assert archive.read_day(SYMBOL, DAY) == data
    else:
        assert result["status"] == "review" and result["diff"] == 2
        assert archive.read_day(SYMBOL, DAY) == local


def test_source_holes_and_bad_m5_not_filled(site, monkeypatch):
    seq = rows(20)
    data = seq[:8] + seq[9:15]
    local = data[1:]
    archive.save_day(SYMBOL, DAY, local)
    ref = five(seq)
    ref[0]["bid"][1] += 1

    async def fetch(api, s, day, granularity="M1"):
        return data if granularity == "M1" else ref

    monkeypatch.setattr(archive, "fetch", fetch)
    r = asyncio.run(m.collect(None, PAIR, "weekly", DAY, NOW))
    assert r["status"] == "review" and r["bad"] == 1 and r["absentCount"] == 1
    assert r["ranges"] == [[T + 480, T + 480]] and not r["added"]
    assert archive.read_day(SYMBOL, DAY) == local
    assert m.detail([], [], [])["checked"] == 0


def test_weekend_empty_weekday_empty_and_truncated(site, monkeypatch):
    async def empty(*args, **kwargs):
        return []

    monkeypatch.setattr(archive, "fetch", empty)
    for day, status in [(DAY, "review"), ("2025-03-01", "closed")]:
        assert asyncio.run(m.collect(None, PAIR, "audit", day, NOW))["status"] == status
    archive.save_day(SYMBOL, DAY, rows(20))
    r = asyncio.run(m.collect(None, PAIR, "daily", DAY, NOW))
    assert r["status"] == "review" and len(archive.read_day(SYMBOL, DAY)) == 20


def test_scheduler_times_storage_and_mutual_exclusion(site, monkeypatch):
    cfg = configured(snapshots=True)
    assert m.scheduled_day(T + 899, cfg.daily) == date(2025, 3, 2)
    assert m.scheduled_day(T + 900, cfg.daily) == date(2025, 3, 3)
    assert m.expiry(date(2024, 2, 29), 1) == date(2023, 2, 28)
    cfg.pairs = [m.Pair(symbol=SYMBOL, archive=True, keep=1)]
    archive.save_day(SYMBOL, "2024-03-03", rows(4))
    archive.save_day(SYMBOL, "2024-03-04", rows(4))
    archive.save_day("USD_JPY", "2024-03-03", rows(4))
    w = worker(cfg)
    snapshots = []
    monkeypatch.setattr(m, "sync", lambda: snapshots.append(1) or {"id": 7})
    monkeypatch.setattr(oanda.Practice, "discover", discover)

    async def empty(*args, **kwargs):
        return []

    monkeypatch.setattr(archive, "fetch", empty)

    async def run():
        w.downloader.task = asyncio.current_task()
        assert not await w.tick(None, NOW)
        w.downloader.task = None
        for _ in range(8):
            await w.tick(None, NOW)

    asyncio.run(run())
    assert snapshots == [1]
    assert not archive.read_day(SYMBOL, "2024-03-03")
    assert archive.read_day(SYMBOL, "2024-03-04")
    assert archive.read_day("USD_JPY", "2024-03-03")


def test_policy_admin_and_single_day_repair(site, monkeypatch):
    host, new = site
    feed = host.app.state.feed
    feed.cfg = oanda.Settings("private-fixture", symbols=(SYMBOL,))
    admin = new("admin")
    alice = new("alice")
    for path in (BASE, BASE + "/run", BASE + "/inspect"):
        assert alice.post(path, json={}).status_code == 403
    assert alice.get(BASE).status_code == 403
    cfg = {
        "config": {
            "pairs": [{"symbol": SYMBOL, "home": False, "archive": True, "keep": 3}]
        }
    }
    assert alice.put(BASE, json=cfg).status_code == 403
    assert admin.put(BASE, json=cfg).status_code == 422
    assert (
        admin.put(BASE, json={"config": {"pairs": [{"symbol": "GBP_USD"}]}}).status_code
        == 422
    )
    assert admin.put(BASE, json={**cfg, "confirmRetention": True}).is_success
    assert admin.post(BASE + "/run", json={}).status_code == 409
    monkeypatch.setattr(oanda.Practice, "discover", discover)

    async def fetch(api, s, day, granularity="M1"):
        sample = rows(15)
        for item in sample:
            item["t"] += archive.midnight(day) - T
        return sample if granularity == "M1" else five(sample)

    monkeypatch.setattr(archive, "fetch", fetch)
    target = {
        "symbol": SYMBOL,
        "day": str(datetime.now(UTC).date() - timedelta(days=1)),
    }
    assert admin.post(BASE + "/inspect", json=target).json()["diff"] == 15
    assert admin.get(BASE).json()["issues"][0]["day"] == target["day"]
    assert (
        admin.post(BASE + "/inspect", json={**target, "repair": True}).json()["added"]
        == 15
    )
    report = admin.get(BASE).json()
    assert len(report["logs"]) == 2 and not report["issues"]
    assert report["summary"][SYMBOL]["checked"] == 3 and "private-fixture" not in str(
        report
    )


def test_home_public_ws_scope_filter_and_age(site):
    host, new = site
    a = new("alice")
    path = "/api/home/ws?workspace=" + a.headers["X-Workspace"]
    for origin, url in (
        ("http://other.test", path),
        ("http://testserver", path + "bad"),
    ):
        with (
            pytest.raises(WebSocketDisconnect),
            a.websocket_connect(url, headers={"origin": origin}),
        ):
            pass
    feed = host.app.state.feed
    feed.discover({SYMBOL: {"digits": 5}, "USD_JPY": {"digits": 3}})
    host.app.state.maintenance.cfg = m.Schedule(
        pairs=[m.Pair(symbol="USD_JPY", home=False)]
    )
    now = time()
    feed.ingest(
        {
            "symbol": SYMBOL,
            "time": replay.stamp(now),
            "ts": now,
            "active": True,
            "bid": 1.018,
            "ask": 1.019,
        }
    )
    with a.websocket_connect(path, headers={"origin": "http://testserver"}) as sock:
        packet = sock.receive_json()
        assert set(packet) == {"time", "pairs", "daily", "hidden", "quoteAge"}
        assert list(packet["pairs"]) == [SYMBOL]
        assert packet["pairs"][SYMBOL] == {
            "bid": 1.018,
            "ask": 1.019,
            "ts": now,
            "state": "live",
        }
    assert packet["quoteAge"] == 30
    assert home.public(feed, set(), now + 6)["pairs"][SYMBOL]["state"] == "live"
    feed.set_quote_age(5)
    assert home.public(feed, set(), now + 6)["pairs"][SYMBOL]["state"] == "stale"
    assert home.public(feed, set(), now + 14)["pairs"][SYMBOL]["state"] == "offline"


def test_daily_only_closed_utc_and_matching_instrument():
    class Source:
        async def get(self, path, **params):
            assert (
                params["alignmentTimezone"] == "UTC" and params["dailyAlignment"] == 0
            )
            return {
                "instrument": SYMBOL,
                "granularity": "D",
                "candles": [raw(rows(1)[0]), dict(raw(rows(1)[0]), complete=False)],
            }

    assert asyncio.run(home.daily(Source(), SYMBOL)) == {DAY: 100.01}
    with pytest.raises(ValueError):
        asyncio.run(home.daily(Source(), "GBP_USD"))


def test_live_comparison_requires_two_fresh_prices(site, monkeypatch):
    host, new = site
    a = new("admin")
    feed = host.app.state.feed
    feed.cfg = oanda.Settings("fixture", symbols=(SYMBOL, "USD_JPY"))
    feed.discover({SYMBOL: {"digits": 5}})
    stamp = time()
    feed.ingest(
        {
            "symbol": SYMBOL,
            "time": replay.stamp(stamp),
            "ts": stamp,
            "active": True,
            "bid": 1.24,
            "ask": 1.26,
        }
    )
    monkeypatch.setattr(oanda.Practice, "discover", discover)
    skew = 0.5

    async def sample(self):
        return [
            {
                "symbol": SYMBOL,
                "ts": stamp - skew,
                "active": True,
                "bid": 1.23,
                "ask": 1.25,
            }
        ]

    monkeypatch.setattr(oanda.Practice, "snapshot", sample)
    good, missing = a.post(BASE + "/compare", json={}).json()
    assert good["delta"] == pytest.approx((1.25 / 1.24 - 1) * 10000)
    assert good["stream"] == 1.25 and "delta" not in missing
    skew = 3
    assert "delta" not in a.post(BASE + "/compare", json={}).json()[0]


def test_weekly_cursor_survives_pause_without_repeating_finished_days(
    site, monkeypatch
):
    monkeypatch.setattr(oanda.Practice, "discover", discover)

    async def empty(*args, **kwargs):
        return []

    monkeypatch.setattr(archive, "fetch", empty)
    cfg = m.Schedule(enabled=True, pairs=[PAIR], lookback=3, recent=1, weekly=2)
    sunday = T + 6 * 86400 + 7200
    w = worker(cfg)

    async def advance():
        for _ in range(12):
            assert await w.tick(None, sunday)
            if w.progress.get("weekly:" + SYMBOL, {}).get("next"):
                break
        else:
            pytest.fail("weekly work was never scheduled")

    asyncio.run(advance())
    w.configure(cfg.model_copy(update={"enabled": False}))
    assert not asyncio.run(worker().tick(None, sunday))
    resumed = worker()
    resumed.configure(cfg)
    assert asyncio.run(resumed.tick(None, sunday))
    assert resumed.progress["weekly:" + SYMBOL]["done"] == "2025-03-08"
    assert not asyncio.run(worker().tick(None, sunday))


def test_home_fallback_never_labels_partial_session_as_close(site):
    data = rows(1)
    data[0]["t"] = T + 86340
    archive.save_day(SYMBOL, DAY, data)
    assert home.cached_closes(SYMBOL) == {DAY: 100.01}
    for key in ("complete", "official"):
        archive.save_day(SYMBOL, DAY, [dict(data[0], **{key: False})])
        assert not home.cached_closes(SYMBOL)
    archive.save_day(SYMBOL, DAY, rows(10))
    assert not home.cached_closes(SYMBOL)


def test_pair_directory_uses_account_instruments_and_does_not_apply(site, monkeypatch):
    host, new = site
    feed = host.app.state.feed
    feed.cfg = oanda.Settings("fixture", symbols=(SYMBOL,))

    async def fake(self, path, **kw):
        return (
            {"accounts": [{"id": "1-2"}]}
            if path == "/accounts"
            else {
                "instruments": [
                    {"name": "EUR_USD", "type": "CURRENCY"},
                    {"name": "BCO_USD", "type": "CFD"},
                    {"name": "USD_CNH", "type": "CURRENCY"},
                ]
            }
        )

    monkeypatch.setattr(oanda.Practice, "get", fake)
    res = new("admin").post("/api/admin/oanda", json={"symbols": "", "lookup": True})
    assert res.json() == {"symbols": ["EUR_USD", "USD_CNH"]}
    assert feed.cfg.symbols == (SYMBOL,)


def test_save_and_run_once_while_paused(site, monkeypatch):
    host, new = site
    feed = host.app.state.feed
    feed.cfg = oanda.Settings("fixture", symbols=(SYMBOL,))
    admin = new("admin")
    w = host.app.state.maintenance
    # Hold the queue until after reconstructing its persisted state.
    monkeypatch.setattr(w, "closing", True)
    w.wake.set()
    monkeypatch.setattr(m, "time", lambda: NOW)
    assert admin.put(BASE, json={"config": {}, "runNow": True}).status_code == 422
    cfg = {
        "enabled": False,
        "lookback": 1,
        "weekly": 0,
        "daily": "22:30",
        "audit": "23:00",
        "pairs": [{"symbol": SYMBOL, "archive": True, "keep": 1}],
    }
    body = {"config": cfg, "runNow": True}
    assert admin.put(BASE, json=body).status_code == 422
    assert admin.put(BASE, json=dict(body, confirmRetention=True)).is_success
    report = admin.get(BASE).json()
    assert report["queued"] and not report["config"]["enabled"]
    tasks = []

    async def record(self, client, kind, pair, day, stamp):
        tasks.append((kind, day, stamp))
        return {"status": "ok"}

    monkeypatch.setattr(m.Worker, "execute", record)
    for n in range(5):
        asyncio.run(worker().tick(None, NOW + 86400 * n))
    assert tasks == [("minutes", DAY2, NOW), ("daily", DAY, NOW), ("audit", DAY, NOW)]
    assert not admin.get(BASE).json()["queued"]
    assert not worker().cfg.enabled


def test_run_once_failure_does_not_repeat_in_background(site, monkeypatch):
    monkeypatch.setattr(m, "time", lambda: NOW)

    def unavailable():
        raise RuntimeError("offline")

    monkeypatch.setattr(m, "sync", unavailable)
    w = worker()
    w.configure(m.Schedule(snapshots=True), force=True)
    assert asyncio.run(w.tick(None, NOW))
    assert not asyncio.run(worker().tick(None, NOW + 3600))
    assert not asyncio.run(worker().tick(None, NOW + 86400))
    assert "snapshot" in worker().progress and "_once" not in worker().progress


def test_snapshot_quality_all_groups_and_archives(monkeypatch):
    from server import quality

    good = {"state": "格式通过", "count": 1, "last": DAY}
    data = {
        "id": 7,
        "research": {"reports": {"spot": {**good, "state": "历史档案"}, "usd": good}},
        "onshore": {"reports": {"h10": good}},
        "benchmarks": {"reports": {"JPY": good}},
        "credit": {"reports": {"AA": {**good, "error": "network"}}},
        "reports": {"monthly": good},
        "checks": [{"name": "check", "ok": False}],
    }
    out = quality.audit(data, date(2025, 3, 12))
    assert set(out["issues"]) == {"research.usd", "credit.AA", "benchmarks.JPY"}
    assert out["rows"]["onshore.h10"]["age"] == 9
    assert out["rows"]["research.spot"]["status"] == "历史档案"
    assert out["rows"]["credit.AA"]["status"] == "缓存"
    assert good["state"] == "格式通过"
    monkeypatch.setattr(m, "sync", lambda: data)
    result = m.snapshot()
    assert result["status"] == "review"
    assert {"credit.AA", "check"} <= set(result["problems"])


def test_home_poll_requires_workspace_and_honors_visibility(site):
    host, new = site
    alice, admin = new("alice"), new("admin")
    quotes = "/api/home/quotes"
    latest = "/api/market/latest"
    assert host.get(quotes).status_code == host.get(latest).status_code == 401
    assert admin.get(quotes).status_code == 403
    assert alice.get(quotes, headers={"X-Workspace": "other"}).status_code == 401
    assert alice.get(latest).json()["id"] == 1
    host.app.state.maintenance.cfg = m.Schedule(
        pairs=[m.Pair(symbol=SYMBOL, home=False)]
    )
    host.app.state.feed.discover({SYMBOL: {"digits": 5}, "USD_JPY": {"digits": 3}})
    response = alice.get(quotes)
    assert response.headers["cache-control"] == "no-store"
    data = response.json()
    assert set(data) == {"time", "pairs", "daily", "hidden", "quoteAge"}
    assert set(data["pairs"]) == set(data["daily"]) == {"USD_JPY"}
    assert data["hidden"] == [SYMBOL]


def test_new_minute_page_invalidates_obsolete_audit(site):
    from sqlalchemy import select

    m.remember(SYMBOL, DAY, {"status": "review"})
    archive.save_day(SYMBOL, DAY, rows(2))
    with m.store.engine.connect() as conn:
        assert conn.execute(select(m.health)).first() is None


def test_total_feed_outage_keeps_previous_snapshot_and_retries(site, monkeypatch):
    from server import sync

    old = m.store.market()
    data = {
        "asof": old["asof"],
        "reports": {"fx": {"count": 3, "state": "缓存", "error": "offline"}},
        "research": {"reports": {"sgx": {"state": "历史档案", "count": 18}}},
    }
    monkeypatch.setattr(m, "sync", lambda: sync.publish(data, old))
    w = worker(m.Schedule(enabled=True, snapshots=True))
    assert asyncio.run(w.tick(None, NOW))
    assert w.progress["snapshot"]["retry"] == NOW + 30
    assert m.store.market() == old
    data["onshore"] = {
        "reports": {"h10": {"state": "格式通过", "count": 1000, "last": DAY}}
    }
    assert asyncio.run(w.tick(None, NOW + 30))
    assert w.progress["snapshot"]["last"]["status"] == "review"
    assert m.store.market()["id"] == old["id"] + 1


@pytest.mark.parametrize("prices", [{}, {"2025-03-02": 1.21}])
def test_home_daily_rejects_empty_and_regressing_pages(site, monkeypatch, prices):
    feed = SimpleNamespace(cfg=oanda.Settings("fixture", symbols=(SYMBOL,)))
    dashboard = home.Dashboard(feed, None)
    dashboard.source = feed.cfg
    dashboard.cache[SYMBOL] = {DAY: 1.25}

    async def fake(*args):
        return prices

    monkeypatch.setattr(home, "daily", fake)
    monkeypatch.setattr(home, "cached_closes", lambda s: {DAY2: 1.28})
    asyncio.run(dashboard.fill(feed.cfg, [SYMBOL]))
    assert dashboard.cache[SYMBOL] == {DAY: 1.25, DAY2: 1.28}
    assert dashboard.expires[SYMBOL] <= time() + 60
