from datetime import date, timedelta

import pytest
from sqlalchemy import create_engine, insert, select

from server import rate_config, store
from server import rate_data as rd
from server import rate_jobs as jobs


@pytest.fixture
def db(tmp_path, monkeypatch):
    engine = create_engine("sqlite:///" + str(tmp_path / "rates.db"))
    monkeypatch.setattr(store, "engine", engine)
    monkeypatch.setattr(store, "root", tmp_path)
    monkeypatch.setenv("BOND_ICE_ENABLED", "1")
    store.initialize()
    yield engine
    engine.dispose()


def legacy(db, rates=None):
    payload = {
        "asof": "2025-03-01",
        "credit": {"reports": {}},
        "benchmarks": {"reports": {}},
    }
    if rates is not None:
        payload["rates"] = rates
    with db.begin() as conn:
        conn.execute(
            insert(store.snapshots).values(asof=payload["asof"], payload=payload)
        )
    return store.market()


def test_repair_versions_and_ledger(db, monkeypatch):
    old = legacy(db)
    with db.begin() as conn:
        conn.execute(
            insert(store.simulations).values(
                owner="alice",
                version=19,
                kind="paper",
                payload={"day": "2025-03-01", "cash": 9999},
            )
        )
    monkeypatch.setattr(
        store.paper, "advance", lambda *_: pytest.fail("unexpected valuation")
    )
    panel = {
        "ice": True,
        "series": {"SOFR": {"2025-03-03": 4.2}},
        "reports": {"SOFR": {"count": 1}},
    }
    new = store.publish_rates(old, panel, kind="backfill")
    assert store.market(old["id"]) == old and new["parent_snapshot"] == old["id"]
    assert new["schema_version"] == 2 and new["modules"]["rates"] == 2
    assert new["market_asof"] == old["asof"] and store.core_snapshot() == old["id"]
    assert store.publish_rates(new, panel) == new and len(store.versions()) == 2
    with pytest.raises(store.ChangedSnapshot):
        store.publish_rates(old, panel)
    with db.connect() as conn:
        row = conn.execute(select(store.simulations)).one()
        assert row.version == 19 and row.payload == {"day": "2025-03-01", "cash": 9999}


def test_network_pool_retry_and_status(monkeypatch):
    import time
    from threading import Lock

    import httpx

    active = peak = 0
    lock = Lock()
    attempts = {}

    def reply(req):
        nonlocal active, peak
        key = req.url.params["id"]
        with lock:
            attempts[key] = attempts.get(key, 0) + 1
            active += 1
            peak = max(peak, active)
        time.sleep(0.006)
        with lock:
            active -= 1
        if key == "1" and attempts[key] < 4:
            raise httpx.ReadTimeout("timeout")
        if key == "2":
            return httpx.Response(403)
        if key == "3" and attempts[key] == 1:
            return httpx.Response(429, headers={"Retry-After": "0"})
        if key == "4" and attempts[key] < 2:
            return httpx.Response(503, headers={"Retry-After": "0"})
        return httpx.Response(200, content=b"ok")

    client = httpx.Client(transport=httpx.MockTransport(reply))
    t = rd.Transport(rd.Policy(), client=client)
    waits = []
    monkeypatch.setattr(t, "wait", lambda seconds: waits.append(seconds) or True)
    requests = {str(i): [rd.FRED + str(i)] for i in range(10)}
    results = {k: b[requests[k][0]][2] for k, b in t.batches(requests)}
    assert peak == 2 and client.is_closed and results["2"] == "HTTP 403"
    assert (
        attempts["1"] == 4
        and attempts["2"] == 1
        and attempts["3"] == attempts["4"] == 2
    )
    assert not results["1"] and {2, 4, 8} <= set(map(int, waits))


def test_key_selection_and_isolation(tmp_path, monkeypatch):
    def fetch(k, src, **kwargs):
        assert src[k][1] in (rd.FRED + "DFEDTARU", rd.FRED + "DFEDTARL")
        if src[k][1].endswith("L"):
            raise OSError()
        return (
            b"observation_date,DFEDTARU\n"
            + b"".join(f"2025-03-{n:02},4.1\n".encode() for n in range(1, 14)),
            "abc",
            "",
        )

    monkeypatch.setattr(rd, "fetch_source", fetch)
    old = {"series": {"SOFR": {"2025-03-02": 3.4}}, "reports": {"SOFR": {"count": 1}}}
    got = rd.refresh(old, date(2025, 3, 14), tmp_path, keys=["DFEDTARU", "DFEDTARL"])
    assert got["series"]["SOFR"] == old["series"]["SOFR"]
    assert got["reports"]["DFEDTARU"]["count"] == 13
    assert got["reports"]["DFEDTARL"]["error"] == "OSError"


def test_tips_pages_annual_cache_and_partial_tenor(monkeypatch, tmp_path):
    from server import treasury_real as tr

    urls = []
    fail = False
    today = date(2026, 1, 5)

    def load(key, src, **kwargs):
        url = src[key][1]
        if "home.treasury.gov" not in url:
            return b"", None, "offline"
        urls.append(url)
        year = 2026 if "=2026" in url else 2025
        if fail and year == 2026:
            return b"", None, "ReadTimeout"
        next_page = year == 2025 and "page=" not in url
        indices = (
            range(5) if year == 2026 else (range(175) if next_page else range(175, 365))
        )
        more = '<link rel="next" href="?page=1"/>' if next_page else ""
        rows = ""
        for n in indices:
            d = date(year, 1, 1) + timedelta(n)
            cols = "".join(
                f"<TC_{i}YEAR>{i / 10}</TC_{i}YEAR>"
                for i in tr.TERMS
                if year == 2025 or i != 7
            )
            rows += f"<properties><NEW_DATE>{d}</NEW_DATE>{cols}</properties>"
        return ("<feed>" + more + rows + "</feed>").encode(), "hash", ""

    monkeypatch.setattr(rd, "fetch_source", load)

    def run(prev=None, review=False):
        return rd.refresh(
            prev,
            today,
            tmp_path,
            policy=rd.Policy(startYear=2025, retries=0),
            keys=tr.KEYS,
            review=review,
        )

    first = run()
    assert len(urls) == 3 and all("=all" not in url for url in urls)
    assert first["reports"]["TIPS5"]["last"] == str(today)
    assert first["reports"]["TIPS7"]["last"] == "2025-12-31"
    assert first["reports"]["TIPS7"]["missingYears"]
    assert len(first["reports"]["TIPS5"]["years"]["2025"]["pages"]) == 2
    assert len(first["series"]["TIPS30"]) == 370
    urls.clear()
    again = run(first)
    assert again["series"] == first["series"] and urls == [rd.REAL.format(year=2026)]
    path = tmp_path / "treasury" / "2025.json"
    path.write_text("broken")
    urls.clear()
    assert run(again)["series"] == again["series"] and len(urls) == 3
    fail = True
    urls.clear()
    last = run(again, True)
    assert last["series"] == again["series"] and len(urls) == 3
    assert last["reports"]["TIPS10"]["state"] == "缓存"


@pytest.fixture
def fred(monkeypatch):
    today = date.today()
    clock = [int(jobs.time())]
    monkeypatch.setattr(jobs, "now", lambda: clock[0])
    all_codes = rd.catalog(True)
    ice = {k: v for k, v in all_codes.items() if k.startswith("BAML")}
    assert len(ice) == 30
    monkeypatch.setattr(rd, "catalog", lambda enabled: ice if enabled else {})
    calls = []
    skip = set()

    def fake(k, src, **kwargs):
        url = src[k][1]
        if not url.startswith(rd.FRED):
            return b"", None, "blocked"
        code = url.split("=")[-1]
        calls.append(code)
        if code in skip:
            return b"", None, "HTTP 403"
        raw = (
            "DATE,"
            + code
            + "\n"
            + "".join(f"{today - timedelta(n)},0.82\n" for n in range(15))
        )
        return raw.encode(), "hash", ""

    monkeypatch.setattr(rd, "fetch_source", fake)
    return clock, calls, skip, list(ice)


def test_upgrade_partial_failure_recovery_and_clock(db, fred):
    clock, calls, skip, keys = fred
    original = legacy(db)
    skip.update(keys[7:])
    worker = jobs.Worker()
    worker.tick()
    m = store.market()
    assert m["id"] == original["id"] + 1 and len(calls) == 30
    assert jobs.status()["run"]["ok"] == 7
    assert jobs.status()["reports"][keys[10]]["retry"] == clock[0] + 900
    assert "rates" not in store.market(original["id"])
    calls.clear()
    worker = jobs.Worker()
    worker.tick()
    worker.tick()
    assert not calls
    clock[0] += 900
    worker.tick()
    assert sorted(calls) == sorted(skip)
    assert store.market()["id"] == m["id"]
    assert jobs.status()["reports"][keys[12]]["retry"] == clock[0] + 3600
    calls.clear()
    clock[0] += 3600
    skip.clear()
    worker.tick()
    assert sorted(calls) == sorted(keys[7:])
    assert all(r["count"] == 15 for r in store.market()["rates"]["reports"].values())
    calls.clear()
    jobs.Worker().tick()
    assert not calls and len(store.versions()) == 3
    jobs.queue("one", keys[0])
    worker.tick()
    assert calls == [keys[0]] and store.market()["id"] == m["id"] + 1
    skip.add(keys[0])
    jobs.queue("one", keys[0])
    worker.tick()
    assert jobs.status()["reports"][keys[0]]["state"] == "缓存"
    assert store.market()["rates"]["series"][keys[0]]
    jobs.queue("failed")
    calls.clear()
    worker.tick()
    assert calls == [keys[0]]
    assert store.market()["id"] == m["id"] + 1


def test_resume_after_process_interruption(db, fred, monkeypatch):
    _, calls, _, keys = fred
    legacy(db)
    real = rd.refresh

    def interrupt(*args, **kw):
        progress = kw["progress"]

        def check(k, rows, r):
            progress(k, rows, r)
            if len(jobs.records()[jobs.META]["completed"]) == 18:
                raise RuntimeError("simulated power loss")

        kw["progress"] = check
        return real(*args, **kw)

    with monkeypatch.context() as patch:
        patch.setattr(rd, "refresh", interrupt)
        with pytest.raises(RuntimeError, match="power loss"):
            jobs.Worker().tick()
    done = jobs.records()[jobs.META]["completed"]
    calls.clear()
    jobs.Worker().tick()
    assert len(done) == 18 and set(calls) == set(keys) - set(done)
    assert jobs.status()["run"]["ok"] == 30
    assert len(store.market()["rates"]["series"]) == 30
    assert store.core_snapshot() == 1


def test_opt_in_and_offline_upgrade(db, fred):
    _, calls, skip, keys = fred
    legacy(db)
    rate_config.write(rd.Policy(ice=False), 0)
    jobs.Worker().tick()
    assert not calls and all(
        r["state"] == "未启用" for r in jobs.status()["reports"].values()
    )
    rate_config.write(rd.Policy(ice=True), 1)
    skip.update(keys)
    jobs.Worker().tick()
    assert len(calls) == 30 and len(store.versions()) == 1
    assert jobs.status()["reports"][keys[0]]["state"] == "不可用"
    calls.clear()
    skip.clear()
    jobs.queue("fill")
    jobs.Worker().tick()
    assert len(calls) == 30 and len(store.versions()) == 2
    assert len(store.market()["rates"]["series"]) == 30
    rate_config.write(rd.Policy(ice=False), 2)
    assert not store.market()["rates"]["series"]
    assert not store.market(2)["rates"]["reports"]


def test_adopt_complete_v022_data_no_fetch(db, fred, tmp_path):
    _, calls, _, keys = fred
    panel = rd.refresh(None, date.today(), tmp_path)
    legacy(db, panel)
    calls.clear()
    jobs.Worker().tick()
    assert len(calls) == 0 and not jobs.status()["needsBackfill"]
    assert len(store.market()["rates"]["reports"]) == len(keys)
    assert len(store.versions()) == 2


def test_recovery_interval_revision_and_timer(db, fred):
    clock, calls, skip, keys = fred
    legacy(db)
    skip.add(keys[0])
    worker = jobs.Worker()
    original = jobs.revision_token()
    worker.tick()
    started = jobs.revision_token()
    assert started != original
    calls.clear()
    rate_config.write(rd.Policy(first=5), 0)
    assert jobs.revision_token() != started
    r = jobs.status()["reports"][keys[0]]
    assert r["retry"] == clock[0] + 300
    clock[0] += 299
    worker.tick()
    assert not calls
    skip.clear()
    clock[0] += 1
    jobs.Worker().tick()
    assert calls == [keys[0]]
    assert jobs.status()["reports"][keys[0]]["retry"] is None


def test_background_upgrade_does_not_call_full_sync(db, fred, monkeypatch):
    import asyncio

    from server import sync

    async def run():
        worker = jobs.Worker()
        worker.task = asyncio.create_task(worker.loop())
        try:
            async with asyncio.timeout(10):
                while not jobs.records().get(jobs.META, {}).get("ended"):
                    await asyncio.sleep(0.02)
        finally:
            await worker.stop()

    with db.begin() as conn:
        conn.execute(
            insert(store.snapshots).values(
                asof="2025-01-01", payload={"asof": "2025-01-01"}
            )
        )
    monkeypatch.setattr(
        sync, "sync", lambda: pytest.fail("rate repair must not run the daily process")
    )
    asyncio.run(run())
    assert store.market()["publication_type"] == "backfill"
    assert store.core_snapshot() == 1
    assert len(fred[1]) == 30


def test_no_new_snapshot_for_all_failed_requests_on_partial_catalog(db, fred):
    _, calls, skip, keys = fred
    k = keys[0]
    today = str(date.today())
    old = legacy(
        db,
        {
            "ice": True,
            "series": {k: {today: 2.0}},
            "reports": {k: {"count": 1, "last": today, "first": today}},
        },
    )
    skip.update(keys)
    jobs.Worker().tick()
    assert len(calls) == 29 and store.market() == old
    assert jobs.status()["reports"][keys[-1]]["state"] == "不可用"
