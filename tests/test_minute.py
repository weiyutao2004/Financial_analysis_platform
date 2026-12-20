"""Offline acceptance checks for historical M1 data, information boundaries and execution."""

import asyncio
import json
from copy import deepcopy
from time import sleep

import httpx
import pytest
from test_workspaces import sign

from server import advisor, archive, arena, oanda, replay

pytest_plugins = ("test_workspaces",)
SYMBOL = "EUR_USD"
DAY = "2025-03-03"
T = archive.midnight(DAY)
BASE = "/api/arena"
ADMIN = "/api/admin/history"


def row(i, px=100, width=0.02):
    return {
        "t": T + i * 60,
        "complete": True,
        "official": True,
        "count": 10,
        **{
            s: [px + d, px + d + 0.04, px + d - 0.04, px + d]
            for s, d in [("bid", 0), ("ask", width), ("mid", width / 2)]
        },
    }


def rows(n=240):
    return [row(i, 100 + i / 100) for i in range(n)]


def raw(r):
    return {
        "time": replay.stamp(r["t"]),
        "volume": r["count"],
        "complete": True,
        **{s: dict(zip("ohlc", r[s], strict=True)) for s in ("bid", "ask", "mid")},
    }


def setup_user(site):
    _, new = site
    archive.save_day(SYMBOL, DAY, rows())
    return new("alice")


def start(a, **kw):
    r = a.post(
        BASE,
        json={
            "length": 10,
            "warm": 30,
            "interval": 5,
            "blind": "dates",
            "start": DAY + "T00:30",
            **kw,
        },
    )
    assert r.status_code == 200, r.text
    return BASE + "/" + str(r.json()["id"])


def model(a):
    assert a.post(
        "/api/lab/model",
        json={"provider": "deepseek", "model": "fixture", "key": "local-test"},
    ).is_success


def test_official_candle_contract_and_invalid_pages():
    data = list(map(raw, rows(5)))

    def transport(r):
        assert r.url.path == "/v3/instruments/EUR_USD/candles"
        q = r.url.params
        assert (
            "count" not in q and q["price"] == "MBA" and q["from"] == DAY + "T00:00:00Z"
        )
        assert q["smooth"] == "false" and q["to"].startswith("2025-03-04")
        return httpx.Response(
            200, json={"instrument": SYMBOL, "granularity": "M1", "candles": data}
        )

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(transport)
        ) as client:
            api = oanda.Practice(oanda.Settings("test-only"), client)
            assert await archive.fetch(api, SYMBOL, DAY) == rows(5)
            for patch in (
                {"time": data[0]["time"]},
                {"time": replay.stamp(T + 17)},
                {"complete": False},
                {"time": replay.stamp(T + 86460)},
                {"volume": -1},
                {"ask": raw(row(4, 98))["ask"]},
                {"mid": raw(row(4, 105))["mid"]},
            ):
                data[-1] = {**raw(row(4, 100.04)), **patch}
                with pytest.raises(ValueError):
                    await archive.fetch(api, SYMBOL, DAY)

    asyncio.run(run())


def test_archive_admin_download_repair_verify_remove(site, monkeypatch):
    host, new = site
    host.app.state.feed.cfg = oanda.Settings("test")
    ops, a = host, new("alice")
    sign(ops, "admin")
    data = {"start": DAY, "end": DAY, "symbols": [SYMBOL]}
    assert a.get(ADMIN).status_code == 403
    assert a.post(ADMIN, json=data).status_code == 403
    assert ops.post(ADMIN, json={**data, "symbols": ["AUD_CAD"]}).status_code == 422
    seq = rows(90)
    actual = seq[1:]

    async def discover(self):
        return {SYMBOL: {}}

    async def fetch(api, s, d, granularity="M1"):
        assert s == SYMBOL and d == DAY
        if granularity == "M1":
            return actual
        return [
            {
                **row(i),
                **{
                    side: [b["o"], b["h"], b["l"], b["c"]]
                    for side in ("mid", "ask", "bid")
                    for b in replay.group(seq[i : i + 5], "M5", side)
                },
            }
            for i in range(0, len(seq), 5)
        ]

    monkeypatch.setattr(oanda.Practice, "discover", discover)
    monkeypatch.setattr(archive, "fetch", fetch)

    def job(mode):
        assert ops.post(ADMIN, json={**data, "mode": mode}).is_success
        for _ in range(200):
            if not host.app.state.archive.active:
                break
            sleep(0.03)
        resp = ops.get(ADMIN).json()
        assert resp["job"]["state"] == "done", resp
        return resp["job"]["summary"][SYMBOL]

    assert job("download")["bars"] == 89
    assert job("download")["skipped"] == 1
    actual = seq
    assert job("check")["diff"] == 1
    assert job("repair")["bars"] == 90
    stats = job("check")
    assert (stats["diff"], stats["checked"], stats["bad"]) == (0, 18, 0)
    actual = deepcopy(seq)
    actual[1]["ask"][1] += 1
    stats = job("check")
    assert stats["bad"] == 1 and stats["diff"] == 1
    game = start(a)
    original = a.get(game).json()
    assert (
        a.post(ADMIN + "/remove", json={**data, "confirm": "DELETE"}).status_code == 403
    )
    assert ops.post(ADMIN + "/remove", json=data).status_code == 422
    assert (
        ops.post(ADMIN + "/remove", json={**data, "confirm": "DELETE"}).json()["days"]
        == 1
    )
    assert not archive.catalog()
    assert a.get(game).json() == original


def test_full_day_and_partial_bar_quote_counts():
    source = rows(1440)
    for i, bar in enumerate(source):
        bar["count"] = i % 13 + 1
    for span in replay.SPANS:
        for sample in [source, source[:637]]:
            candles = replay.visible(sample, 20, span, "mid", True)
            for candle in candles:
                segment = sample[candle["start"] + 20 : candle["end"] + 21]
                assert candle["count"] == sum(r["count"] for r in segment)
            assert sum(c["count"] for c in candles) == sum(x["count"] for x in sample)


def test_cutoffs_all_spans_prices_and_indicators():
    source = rows(1440)
    cfg = arena.Setup(warm=637, length=90).model_dump(
        exclude={"symbol", "start", "end"}
    )
    g = arena.initialize(None, cfg, SYMBOL, source[:727])
    future = deepcopy(source)
    future[648] = row(648, 9000)
    for span in replay.SPANS:
        for side in ("bid", "mid", "ask"):
            x = arena.view(g, source, 1, 1, span, side)
            y = arena.view(g, future, 1, 1, span, side)
            assert x == y
            assert x["bars"][-1]["end"] == -1
            assert x["bars"][-1]["complete"] == (span == "M1")
            if span == "H1":
                assert x["bars"][-1]["start"] == -37
    assert arena.snapshot(source, cfg, g["bot"]) == arena.snapshot(
        future, cfg, g["bot"]
    )
    g["bot"]["step"] = g["human"]["step"] = 12
    assert arena.view(g, source, 1, 1) != arena.view(g, future, 1, 1)
    assert arena.snapshot(source, cfg, g["bot"]) != arena.snapshot(
        future, cfg, g["bot"]
    )


@pytest.mark.parametrize("mode", ["sync", "async"])
def test_sealed_clocks_same_actions_same_results(site, monkeypatch, mode):
    _, new = site
    a = setup_user(site)
    b, admin = new("bob"), new("admin")
    model(a)
    path = start(a, mode=mode, fee=2, financing=5, slip=1)
    assert not b.get(BASE).json()["items"]
    assert b.get(path).status_code == 404 and admin.get(path).status_code == 403
    assert b.post(path, json={"op": "finish", "version": 1}).status_code == 404
    assert (
        a.post(path, json={"version": 1, "choice": {}, "step": 101}).status_code == 422
    )
    assert a.get(path + "?span=M2").status_code == 422
    prompts = []
    choices = [
        {"action": "long", "leverage": 10},
        {"action": "close", "ticket": 1, "percent": 50},
    ]

    def fake(c, msgs):
        raw = msgs[-1]["content"]
        assert not any(
            word in raw
            for word in (
                "2025-",
                SYMBOL,
                "bot",
                "human",
                "alice",
                "USD",
                "local-test",
                "units",
                "symbol",
                "snapshot",
            )
        )
        prompts.append(json.loads(raw))
        return json.dumps(choices[len(prompts) - 1])

    monkeypatch.setattr(advisor, "complete", fake)
    for i, choice in enumerate(choices):
        before = a.get(path + "?reveal=1&span=H4").json()
        assert "bot" not in before and "symbol" not in before and "dates" not in before
        assert before["step"] == 5 * i and before["bars"][-1]["end"] == 5 * i - 1
        body = {"version": i + 1, "choice": choice}
        assert a.post(path, json=body).is_success
        assert a.post(path, json=body).status_code == 409
    if mode == "async":
        assert not prompts
        for i in range(2):
            assert "bot" not in a.get(path).json()
            assert a.post(path, json={"version": i + 3, "op": "agent"}).is_success
    r = a.get(path).json()
    assert [p["step"] for p in prompts] == [0, 5]
    assert len(prompts[0]["prices"]["M1"]) == 30
    assert r["phase"] == "done" and r["ranked"] and r["symbol"] == SYMBOL
    assert r["calls"] == 2 and r["human"] == r["bot"]
    assert (
        len(r["human"]["history"]) == 2 and r["human"]["history"][0]["entryStep"] == 1
    )
    assert r["human"]["history"][0]["price"] == pytest.approx(100.32 * 1.0001)
    assert r["benchmarks"].keys() == {"cash", "long", "short", "ma"}
    clone = a.post(
        path, json={"version": r["version"], "op": "rematch", "agent": "ma"}
    ).json()
    rematch = BASE + "/" + str(clone["id"])
    for v in (1, 2):
        assert a.post(rematch, json={"version": v, "op": "agent"}).is_success
    result = a.get(rematch).json()
    assert (
        not result["ranked"]
        and result["human"] == r["human"]
        and result["model"] == "MA20"
    )


def test_locked_on_model_failure_and_abort_has_no_future(site, monkeypatch):
    a = setup_user(site)
    model(a)
    assert (
        a.post(
            BASE,
            json={"mode": "sync", "length": 10, "warm": 30, "interval": 1, "budget": 1},
        ).status_code
        == 422
    )
    path = start(a, mode="sync", budget=2)
    monkeypatch.setattr(advisor, "complete", lambda *args: "invalid")
    assert a.post(path, json={"version": 1, "choice": {"action": "short"}}).is_success
    state = a.get(path).json()
    assert state["locked"] and state["step"] == 0 and state["error"]
    assert a.post(path, json={"version": 2, "choice": {}}).status_code == 422
    monkeypatch.setattr(advisor, "complete", lambda *args: '{"action":"wait"}')
    assert a.post(path, json={"version": 2, "op": "retry"}).is_success
    assert a.get(path).json()["human"]["positions"][0]["side"] == -1
    assert a.post(path, json={"version": 3, "op": "finish"}).is_success
    end = a.get(path + "?span=M1").json()
    assert not end["ranked"] and len(end["bars"]) == 35 and "bot" not in end
    assert end["end"] == replay.stamp(T + 35 * 60)


@pytest.mark.parametrize("direction", ["long", "short"])
def test_intrabar_stop_takes_precedence_and_gap(direction):
    cfg = arena.Setup(warm=20, interval=1, length=3, spread=0, slip=0).model_dump()
    for gap in (True, False):
        bars = [row(k, 100, 0) for k in range(23)]
        a = replay.init(cfg, SYMBOL)
        if gap:
            bars[21] = row(21, 95 if direction == "long" else 105, 0)
        else:
            for side in ("bid", "ask", "mid"):
                bars[21][side] = [100, 102, 98, 100]
        replay.step(
            a, SYMBOL, cfg, bars, replay.Choice(action=direction, stop=1, take=1)
        )
        replay.step(a, SYMBOL, cfg, bars, replay.Choice())
        assert a["history"][0]["reason"] == "止损" and a["ambiguous"] == int(not gap)
        assert a["history"][0]["exit"] == 100 + (-1 if direction == "long" else 1) * (
            5 if gap else 1
        )


def test_margin_and_intermediate_minutes():
    cfg = arena.Setup(warm=20, length=5, interval=5, spread=0).model_dump()
    bars = [row(k, 100, 0) for k in range(25)]
    bars[22] = row(22, 95, 0)
    a = replay.init(cfg, SYMBOL)
    replay.step(
        a, SYMBOL, cfg, bars, replay.Choice(action="long", leverage=20, allocation=100)
    )
    assert a["history"][0]["reason"] == "强制平仓"
    assert a["history"][0]["exitStep"] == 3 and a["balance"] == 0


def test_block_duplicate_paid_decisions_and_budget(site, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    a = setup_user(site)
    model(a)
    path = start(a, mode="sync", budget=2)
    calls = []

    def predict(conn, msgs):
        calls.append(1)
        sleep(0.04)
        return "malformed" if len(calls) == 1 else '{"action":"wait"}'

    monkeypatch.setattr(advisor, "complete", predict)

    def submit(_):
        return a.post(path, json={"version": 1, "choice": {}}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(submit, [1, 2])) == [200, 409]
    assert len(calls) == 1
    assert a.post(path, json={"version": 2, "op": "retry"}).is_success
    assert a.post(path, json={"version": 3, "choice": {}}).is_success
    denied = a.get(path).json()
    assert (
        denied["step"] == 5
        and denied["locked"]
        and len(calls) == 2
        and denied["calls"] == 2
    )
    assert a.post(path, json={"version": 4, "op": "budget", "budget": 3}).is_success
    assert a.post(path, json={"version": 5, "op": "retry"}).is_success
    assert a.get(path).json()["ranked"] and len(calls) == 3


def test_download_resume_after_restart_and_interrupted_job(site, monkeypatch):
    host, _ = site
    cfg = oanda.Settings("fixture")
    calls = []

    async def discover(self):
        return {SYMBOL: {}}

    async def request(api, mode, s, day):
        calls.append(day)
        if day == DAY and len(calls) == 1:
            host.app.state.archive.pause = True
        return {"bars": 1}

    monkeypatch.setattr(archive, "page", request)
    monkeypatch.setattr(oanda.Practice, "discover", discover)
    job = archive.new_job(archive.Plan(symbols=[SYMBOL], start=DAY, end="2025-03-04"))
    asyncio.run(host.app.state.archive.run(cfg, job))
    assert calls == [DAY] and archive.load_job()["state"] == "paused"
    archive.persist({**job, "state": "running"})
    downloader = archive.Downloader()
    assert archive.load_job()["state"] == "paused"

    async def resume():
        downloader.start(cfg, archive.load_job())
        await downloader.task

    asyncio.run(resume())
    assert calls == [DAY, "2025-03-04"] and archive.load_job()["index"] == 2


def test_member_purge_keeps_another_players_tape_and_shared_data(site):
    from sqlalchemy import select, update
    from test_workspaces import PWD

    from server import accounts, store

    host, new = site
    a = setup_user(site)
    b = new("bob")
    first = start(a)
    second = start(b)
    old = b.get(second).json()
    assert a.post(
        "/api/close-account", json={"login": "alice", "password": PWD}
    ).is_success
    with store.engine.begin() as db:
        db.execute(update(store.pauses).values(deadline=1))
    accounts.purge(host.app.state.feed)
    with store.engine.connect() as db:
        assert db.scalars(select(arena.matches.c.id)).all() == [
            int(second.rsplit("/", 1)[1])
        ]
    assert b.get(first).status_code == 404 and b.get(second).json() == old
    assert archive.catalog()[0]["bars"] == 240


def test_open_and_blind_api_visible_prefix_and_contracts(site):
    a = setup_user(site)
    path = start(a, blind="open", symbol=SYMBOL, end=DAY + "T00:37")
    original = a.get(path + "?span=M1&side=ask").json()
    assert original["length"] == 7 and original["bars"][-1]["label"] == DAY + " 00:29"
    assert original["bars"][-1]["c"] == pytest.approx(100.31)
    assert a.post(
        path, json={"version": 1, "choice": {"action": "long", "leverage": 2}}
    ).is_success
    assert a.post(
        path,
        json={
            "version": 2,
            "choice": {"action": "modify", "ticket": 1, "stop": 1, "take": 1},
        },
    ).is_success
    result = a.get(path).json()
    pos = result["human"]["history"][0]
    assert pos["openTime"] == replay.stamp(T + 30 * 60)
    assert pos["closeTime"] == replay.stamp(T + 37 * 60)
    assert pos["take"] == 1 and result["step"] == 7
    hidden = start(a, blind="random")
    old = a.get(hidden).json()
    for span in replay.SPANS:
        for side in ["mid", "bid", "ask"]:
            r = a.get(
                hidden + f"?span={span}&side={side}&reveal=true&until=99999"
            ).json()
            assert all(
                key not in r
                for key in ("start", "end", "dates", "symbol", "bot", "benchmarks")
            )
            assert r["bars"][-1]["end"] == -1
            assert r["step"] == 0 and r["version"] == 1
            assert "2025-03-" not in json.dumps(r)
    assert a.get(hidden).json() == old


def test_costs_and_partial_exits_match_hand_calculation():
    cfg = arena.Setup(
        warm=20, length=3, interval=1, slip=1, fee=2, initial=10000
    ).model_dump()
    bars = [row(k, 100, 0.02) for k in range(23)]
    bars[21] = row(21, 101, 0.02)
    bars[22] = row(22, 102, 0.02)
    a = replay.init(cfg, SYMBOL)
    replay.step(
        a, SYMBOL, cfg, bars, replay.Choice(action="long", allocation=50, leverage=2)
    )
    replay.step(
        a, SYMBOL, cfg, bars, replay.Choice(action="close", ticket=1, percent=40)
    )
    assert a["positions"][0]["margin"] == 3000
    replay.step(a, SYMBOL, cfg, bars, replay.Choice(action="all"))
    entry = 100.02 * 1.0001
    units = 10000 / entry
    expected = round(units * 0.4 * (101 * 0.9999 - entry) - 2.8, 2) + round(
        units * 0.6 * (102 * 0.9999 - entry) - 3.2, 2
    )
    assert a["balance"] == pytest.approx(10000 + expected)
    assert len(a["history"]) == 2 and a["spent"] > 6
