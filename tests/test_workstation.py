"""Real HTTP sessions, controlled exchange clocks and isolated strategy execution."""

from time import sleep

import pytest
from test_etf import A, B, D, make
from test_strategy_lab import account, publish, raw

from server import accounts, automation, studio
from server import strategy_runner as runner

pytest_plugins = ("test_workspaces",)
ADMIN = "/api/admin/strategy"
ST = "/api/studio"
PAPER = "/api/etf-paper"
SOURCE = """
FEATURES = [('momentum', 3, 0)]
EVERY = 5
def train(ctx):
    return ctx.ridge(*ctx.samples())
def on_close(ctx):
    assert ctx.history(ctx.symbol, 60, 'd')[-1] == ctx.day
    assert max(ctx.history(ctx.symbol, 60, 'd')) <= ctx.day
    assert ctx.day not in ctx.model
    print(ctx.day, ctx.predict())
    return {ctx.symbol:0.7}
"""


def plan(v):
    return {
        "name": "paper",
        "symbol": A,
        "benchmark": B,
        "versions": v,
        "source": SOURCE,
        "trainFrom": D[0],
        "start": D[75],
        "testFrom": D[105],
        "end": D[-1],
    }


def grant(admin, **flags):
    r = admin.get(ADMIN).json()
    member = next(m for m in r["members"] if m["login"] == "alice")
    body = {"login": "alice", "created": member["created"], "rights": flags}
    result = admin.post(ADMIN, json=body)
    assert result.status_code == 200, result.text


@pytest.mark.usefixtures("researchers")
def test_isolated_projects(site, monkeypatch):
    _, new = site
    a, b, m = map(new, ["alice", "bob", "admin"])
    v = publish(raw())
    body = plan(v)
    assert a.get(ADMIN).status_code == 403
    assert m.get(ST).json() == []
    assert m.get(ST + "/access").json()["python"] is True
    assert not m.get(ST + "/access").json()["auto"]
    assert m.get("/api/research/v1/datasets").is_success
    assert a.post(ST + "?run=true", json=body).status_code == 403
    saved = a.post(ST, json=body)
    assert saved.status_code == 200, saved.text
    uri = f"{ST}/{saved.json()['id']}"
    assert a.get(uri).json()["status"] == "saved"
    assert m.get(uri).status_code == 404
    assert b.get(uri).status_code == 404
    assert b.get(ST).json() == []
    assert b.post(uri + "/test", json={}).status_code == 404
    assert a.post(uri + "/test", json={}).status_code == 409
    grant(m, python=True, expires=1)
    assert a.post(ST + "?run=true", json=body).status_code == 403
    monkeypatch.setenv("BOND_DISABLE_WASI", "1")
    grant(m, python=True)
    assert a.post(ST + "?run=true", json=body).status_code == 503
    assert a.post(ST, json=body | {"testFrom": D[70]}).status_code == 422
    for bad in [{A: -0.1}, {A: 1.1}, {A: 0.9, B: 0.2}, {A: True}, {"other": 0.2}]:
        with pytest.raises(ValueError):
            runner.target(bad, v)


def poll(a, url):
    for _ in range(240):
        r = a.get(url).json()
        if r["status"] not in studio.ACTIVE:
            return r
        sleep(0.2)
    pytest.fail(str(r["status"]))


@pytest.mark.skipif(not runner.available(), reason="WASI image is optional")
@pytest.mark.usefixtures("researchers")
def test_real_wasi(site, monkeypatch):
    _, new = site
    a, b, m = map(new, ["alice", "bob", "admin"])
    grant(m, python=True, daily=1, auto=True)
    v = publish(raw())
    body = plan(v)
    r = a.post(ST + "?run=true", json=body)
    assert r.status_code == 200, r.text
    uri = f"{ST}/{r.json()['id']}"
    first = poll(a, uri)
    assert first["status"] == "complete", first["error"]
    assert m.get(uri).status_code == 404
    assert b.get(uri).status_code == 404
    assert a.post(ST + "?run=true", json=body).status_code == 429
    val = first["report"]["validation"]
    assert "train" in first["report"], first["report"].get("trainWarning")
    train = first["report"]["train"]
    assert train["series"][0]["d"] == D[0]
    assert train["series"][-1]["d"] < D[75]
    assert train["model"] == val["model"]
    assert first["report"]["test"]["series"][0]["nav"] == body.get("capital", 100000)
    assert val["training"]["mature"] < D[75]
    assert val["series"][-1]["d"] < D[105]
    assert a.post(uri + "/test", json={}).status_code == 409
    last = poll(a, uri)
    assert last["status"] == "complete", last["error"]
    report = last["report"]["test"]
    assert val["model"] == report["model"]
    assert report["series"][0]["d"] == D[105]
    assert report["orders"][0]["d"] == D[106]
    assert report["signals"][0]["target"] == {A: 0.7}
    assert first["hash"] == last["hash"]
    monkeypatch.setattr(accounts, "now", lambda: D[-1] + "T12:00:00+00:00")
    r = a.post(PAPER, json=account(v, mode="daily", weights={A: 70}, capital=100000))
    assert r.status_code == 200, r.text
    portfolio = str(r.json()["id"])
    url = "/api/automation/" + portfolio
    assert (
        a.post(
            url, json={"mode": "auto", "source": "python", "job": last["id"]}
        ).status_code
        == 200
    )
    assert a.get(PAPER).json()[0]["strategy"] == {"job": last["id"], "active": True}
    assert b.get(PAPER).json() == []
    assert a.post(url + "/sync", json={}).status_code == 200
    state = a.get(url).json()
    assert state["events"][0]["state"] == "locked", state
    assert state["events"][0]["target"] == {A: 0.7}
    assert a.post(url + "/pause", json={}).status_code == 200
    assert not a.get(url).json()["active"]
    detail = a.get(PAPER + "/" + portfolio).json()
    assert (
        a.post(
            PAPER + "/" + portfolio,
            json={"op": "cancel", "revision": detail["revision"]},
        ).status_code
        == 409
    )
    # Future revisions cannot influence any earlier decision.
    changed = raw()
    changed[A][-1]["c"] += 0.03
    changed[A][-1]["h"] += 0.03
    next_plan = runner.Plan(**plan(publish(changed)))
    assert runner.run(next_plan, None) == val


@pytest.mark.skipif(not runner.available(), reason="WASI image is optional")
def test_guest_resources(monkeypatch):
    monkeypatch.setenv("MODEL_SECRET_TEST", "never expose")
    with runner.Sandbox() as vm:
        vm.ask(
            source="""
import os
assert not os.getenv('MODEL_SECRET_TEST')
for path in ['/etc/passwd','/workspace','/proc/self/environ']:
    assert not os.path.exists(path)
def on_close(ctx):
    return None
"""
        )
        vm.deadline = 0
        with pytest.raises(ValueError, match="超时"):
            vm.ask(op="close")


def book(site, monkeypatch, **kw):
    _, new = site
    a, b, m = map(new, ["alice", "bob", "admin"])
    monkeypatch.setattr(accounts, "now", lambda: D[0] + "T12:00:00+00:00")
    v = publish({A: make([100])})
    r = a.post(
        PAPER, json=account(v, mode="daily", weights={A: 70}, capital=100000, **kw)
    )
    assert r.status_code == 200, r.text
    key = str(r.json()["id"])
    uri = "/api/automation/" + key
    assert a.post(uri, json={}).status_code == 403
    assert m.get(uri).status_code == 403
    assert b.get(uri).status_code == 404
    assert b.post(uri + "/sync", json={}).status_code == 404
    grant(m, observe=True, auto=True)
    return a, m, uri, PAPER + "/" + key


@pytest.mark.usefixtures("researchers")
def test_portfolio_automatic_settlement(site, monkeypatch):
    a, m, url, account_url = book(site, monkeypatch)
    assert a.post(url, json={"mode": "auto"}).status_code == 200
    assert a.post(url + "/sync", json={}).status_code == 200
    r = a.get(account_url).json()
    assert r["ledger"]["pending"] == [D[0], {A: 0.7}]
    assert (
        a.post(
            account_url, json={"op": "cancel", "revision": r["revision"]}
        ).status_code
        == 409
    )
    assert a.post(url + "/sync", json={}).status_code == 200
    assert len(a.get(url).json()["events"]) == 1
    monkeypatch.setattr(accounts, "now", lambda: D[1] + "T12:00:00+00:00")
    publish({A: make([100, 101])})
    automation.sweep()
    automation.sweep()
    assert a.post(url + "/sync", json={}).status_code == 200
    r = a.get(account_url).json()
    assert len(r["ledger"]["orders"]) == 1
    order = r["ledger"]["orders"][0]
    assert order["d"] == D[1] and order["signal"] == D[0]
    assert r["ledger"]["nav"] == pytest.approx(
        100000 + (101 - order["price"]) * order["qty"] - order["fee"]
    )
    assert len(r["series"]) == 2
    assert a.get(url).json()["events"][0]["state"] == "hold"
    grant(m)
    assert not a.get(url).json()["active"]


@pytest.mark.parametrize(
    ("mode", "limit", "late", "expected"),
    [
        ("observe", 80, False, "observed"),
        ("auto", 50, False, "blocked"),
        ("auto", 80, True, "missed"),
    ],
)
@pytest.mark.usefixtures("researchers")
def test_no_execution(site, monkeypatch, mode, limit, late, expected):
    a, _, url, account_url = book(site, monkeypatch)
    if late:
        monkeypatch.setattr(accounts, "now", lambda: D[1] + "T01:15:00+00:00")
    assert a.post(url, json={"mode": mode, "limit": limit}).status_code == 200
    assert a.post(url + "/sync", json={}).status_code == 200
    d = a.get(url).json()
    assert d["events"][0]["state"] == expected, d
    assert d["active"] == (expected != "blocked")
    assert not a.get(account_url).json()["ledger"]["pending"]


@pytest.mark.usefixtures("researchers")
def test_missing_market_session_blocks_fill_until_repaired(site, monkeypatch):
    a, _, url, account_url = book(site, monkeypatch)
    assert a.post(url, json={"mode": "auto"}).status_code == 200
    assert a.post(url + "/sync", json={}).status_code == 200
    monkeypatch.setattr(accounts, "now", lambda: D[2] + "T12:00:00+00:00")
    bars = make([100, 101, 102])
    publish({A: [bars[0], bars[2]]})
    automation.sweep()
    assert a.get(account_url).json()["day"] == D[0]
    assert "缺失" in a.get(url).json()["message"]
    publish({A: bars})
    automation.sweep()
    (order,) = a.get(account_url).json()["ledger"]["orders"]
    assert order["d"] == D[1]
    assert a.get(account_url).json()["day"] == D[2]


@pytest.mark.usefixtures("researchers")
def test_cancel_and_recovery(site, monkeypatch):
    from sqlalchemy import update

    from server import store

    _, new = site
    a, m = map(new, ["alice", "admin"])
    monkeypatch.setattr(runner, "available", lambda: True)
    # The worker captures process when the lifespan starts. Stop it before simulating a crash.
    site[0].portal.call(site[0].app.state.studio.stop)
    grant(m, python=True)
    body = plan(publish(raw()))
    saved = a.post(ST, json=body).json()["id"]
    url = ST + "/" + str(saved)
    for state, expected in (("running", "queued"), ("testing", "locked")):
        with store.engine.begin() as db:
            db.execute(
                update(studio.versions)
                .where(studio.versions.c.id == saved)
                .values(status=state)
            )
        studio.recover()
        assert a.get(url).json()["status"] == expected
        assert a.post(ST + "?run=true", json=body).status_code == 409
    grant(m)
    assert a.get(url).status_code == 403
    grant(m, research=True)
    assert a.get(url).json()["status"] == "cancelled"


@pytest.mark.usefixtures("researchers")
def test_draft_versions_and_owner_scoping(site):
    _, new = site
    a, b, m = map(new, ["alice", "bob", "admin"])
    draft = plan(publish(raw())) | {"project": "draft_personal_1"}
    url = ST + "/drafts"
    assert a.put(url + "?revision=0", json=draft).json() == {"revision": 1}
    assert a.put(url + "?revision=0", json=draft).status_code == 409
    assert b.get(url).json() == m.get(url).json() == []
    assert b.delete(url + "/draft_personal_1?revision=1").status_code == 409
    saved = a.post(ST, json=draft).json()["id"]
    assert a.put(url + "?revision=1", json=draft | {"source": "# new"}).is_success
    assert a.get(url).json()[0]["plan"]["source"] == "# new"
    assert a.delete(url + "/draft_personal_1?revision=2").is_success
    assert a.get(url).json() == []
    assert a.get(ST + "/" + str(saved)).json()["plan"]["source"] == SOURCE


def test_delete_scheduled_paper_preserves_other_accounts_and_rejects_late_worker(
    site, monkeypatch
):
    from sqlalchemy import select

    from server import etf_paper, store

    a, admin, url, path = book(site, monkeypatch)
    b = site[1]("bob")
    assert a.post(url, json={"mode": "auto"}).is_success
    assert a.post(url + "/sync", json={}).is_success
    current = a.get(path).json()
    ident = current["id"]
    with store.engine.connect() as db:
        dep = db.execute(select(automation.deployments)).one()
        assert db.execute(select(automation.events)).first()
    row = etf_paper.find(dep.owner, ident)
    endpoint = path + "?version=" + str(current["revision"])
    assert b.delete(endpoint).status_code == 404
    assert admin.delete(endpoint).status_code == 403
    assert a.delete(path + "?version=1").status_code == 409
    assert a.get(url).json()["active"] and a.get(url).json()["events"]
    assert a.delete(endpoint).is_success
    automation.persist(dep, row, False, "late update")
    assert not automation.sweep()
    assert a.get(url).status_code == 404 and a.get(path).status_code == 404
    assert a.get(PAPER).json() == []
    with store.engine.connect() as db:
        for t in (automation.deployments, automation.events):
            assert not db.execute(select(t)).first()
    follow = b.post(
        PAPER, json=account(current["config"]["versions"], mode="daily")
    ).json()
    assert follow["id"] > ident
    assert not b.get("/api/automation/" + str(follow["id"])).json()["active"]
