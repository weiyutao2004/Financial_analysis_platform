from copy import deepcopy

import pytest
from test_etf import A, B, D, make
from test_strategy_lab import publish
from test_workstation import grant

from server import local_strategy as local

pytest_plugins = ("test_workspaces",)
ROOT = "/api/local/v1"
VER = ROOT + "/versions"
SOURCE = """EVERY=1
def on_close(ctx):
    return {ctx.symbol: ctx.params["allocation"] * ctx.model["scale"]}
"""


def payload(v, key="upload-01"):
    return {
        "request_id": key,
        "manifest": {
            "project": "组合",
            "mode": "A",
            "symbol": A,
            "benchmark": B,
            "versions": v,
            "start": D[0],
            "end": D[0],
            "capital": 100000,
            "costs": {
                "commission": 1,
                "minimum": 0,
                "slippage": 0,
                "spreadCost": 0,
                "participation": 100,
                "lot": 100,
            },
            "code_sha256": local.sha(SOURCE),
            "source": SOURCE,
            "parameters": {"allocation": 0.5},
            "model": {"scale": 1},
            "every": 1,
        },
        "report": {
            "stats": {"gain": 0},
            "orders": [],
            "signals": [],
            "series": [{"d": D[0], "nav": 100000}],
            "custom": {"engine": "private"},
        },
    }


def clients(site):
    _, new = site
    a, b, m = map(new, ["alice", "bob", "admin"])
    grant(m, local=True, python=True, auto=True, observe=True)
    v = publish({A: make([100]), B: make([100])})
    return a, b, m, payload(v)


@pytest.mark.usefixtures("researchers")
def test_sdk_download(site):
    from io import BytesIO
    from zipfile import ZipFile

    _, new = site
    a = new("alice")
    response = a.get(ROOT + "/sdk.zip")
    assert response.is_success
    with ZipFile(BytesIO(response.content)) as kit:
        assert {
            "README.md",
            "docs/PythonAPI.md",
            "VERSION.json",
            "bootstrap.py",
            ".env.example",
            "requirements.lock",
        } <= set(kit.namelist())
        wheels = [k for k in kit.namelist() if k.endswith(".whl")]
        assert len(wheels) == 2
        for key in wheels:
            with ZipFile(BytesIO(kit.read(key))) as wheel:
                for filename in wheel.namelist():
                    if filename.endswith(".py"):
                        compile(wheel.read(filename), filename, "exec")
        for name in kit.namelist():
            if name.endswith(".py"):
                compile(kit.read(name), name, "exec")


@pytest.mark.usefixtures("researchers")
def test_local_upload_and_freeze(site):
    a, b, m, body = clients(site)
    assert b.post(VER, json=body).status_code == 403
    b_payload(body)
    token = a.post(ROOT + "/tokens", json={"label": "ci", "scopes": ["upload"]}).json()[
        "token"
    ]
    hdr = {"Authorization": "Bearer " + token}
    resp = a.post(VER, json=body, headers=hdr)
    assert resp.is_success, resp.text
    v = resp.json()
    path = VER + "/" + v["id"]
    assert a.post(VER, json=body).json() == v
    assert a.get(VER).json()[0]["name"] == "组合"
    assert a.get("/api/studio").json() == []
    assert b.get(path).status_code == 404 and m.get(path).status_code == 403
    assert a.get(path, headers=hdr).status_code == 403
    assert a.get(path).json()["report"] == body["report"]
    confirmation = {"digest": v["digest"]}
    assert a.post(path + "/freeze", json=confirmation, headers=hdr).status_code == 403
    assert a.post(path + "/freeze", json={"digest": "0" * 64}).status_code == 409
    for _ in range(2):
        assert a.post(path + "/freeze", json=confirmation).is_success
    assert a.put(path, json=body).status_code == 405
    changed = deepcopy(body)
    changed["manifest"]["parameters"]["allocation"] = 0.7
    assert a.post(VER, json=changed).status_code == 409
    changed["request_id"] = "upload-02"
    assert a.post(VER, json=changed).json()["number"] == 2
    assert a.get(path).json()["manifest"]["parameters"] == {"allocation": 0.5}
    changed["manifest"]["source"] = SOURCE
    assert a.post(VER, json=changed).status_code == 422
    rt = a.post("/api/research/v1/tokens", json={"label": "r", "days": 1}).json()[
        "token"
    ]
    assert (
        a.post(VER, json=body, headers={"Authorization": "Bearer " + rt}).status_code
        == 403
    )
    assert a.get("/api/etf-paper", headers=hdr).status_code == 403
    assert a.delete(
        ROOT + "/tokens/" + a.get(ROOT + "/tokens").json()[0]["id"]
    ).is_success
    assert a.post(VER, json=body, headers=hdr).status_code == 401


RUN = ROOT + "/runs"


def ready(a, body):
    v = a.post(VER, json=body).json()
    res = a.post(VER + "/" + v["id"] + "/freeze", json={"digest": v["digest"]})
    assert res.is_success, res.text
    return v


def clock(monkeypatch, i=0):
    from server import accounts

    monkeypatch.setattr(accounts, "now", lambda: D[i] + "T10:00:00+00:00")


def deploy(a, v, key="deploy-01", **extra):
    args = {"version": v["id"], "request_id": key, "action": "auto", **extra}
    res = a.post(RUN, json=args)
    assert res.is_success, res.text
    assert a.post(RUN, json=args).json() == res.json()
    return RUN + "/" + res.json()["id"], res.json()["book"]


@pytest.mark.skipif(not local.runner.available(), reason="WASI image is optional")
@pytest.mark.usefixtures("researchers")
def test_hosted_frozen_account_and_isolation(site, monkeypatch):
    from server import automation

    a, b, _, body = clients(site)
    clock(monkeypatch)
    mismatch = deepcopy(body)
    mismatch["manifest"]["source"] += "\n"
    assert a.post(VER, json=mismatch).status_code == 422
    v = a.post(VER, json=body).json()
    assert (
        a.post(RUN, json={"request_id": "rejected", "version": v["id"]}).status_code
        == 409
    )
    v = ready(a, body)
    path, book = deploy(a, v)
    assert b.get(path).status_code == 404
    assert b.get(RUN).json() == []
    assert (
        b.post(
            path + "/state", json={"request_id": "bad-pause", "action": "pause"}
        ).status_code
        == 404
    )
    assert b.get(f"/api/etf-paper/{book}").status_code == 404
    automation.sweep()
    before = a.get(path).json()
    assert before["decisions"][0]["target"] == {A: 0.5}, before
    assert before["decisions"][0]["state"] == "locked"
    publish({A: make([100, 102]), B: make([100, 100])})
    clock(monkeypatch, 1)
    automation.sweep()
    after = a.get(path).json()
    point = after["series"][-1]
    assert point["positions"][A] == 500 and point["fees"] == 5.1
    assert point["nav"] == 99994.9 and len(point["orders"]) == 1
    assert a.get(VER + "/" + v["id"]).json()["report"] == body["report"]
    assert a.get("/api/studio").json() == []


def b_payload(body):
    m = body["manifest"]
    m.pop("source")
    m.update(mode="B", model={"format": "json", "sha256": local.sha("model")})
    return body


def agent_header(a, path):
    res = a.post(ROOT + "/tokens", json={"label": "Agent", "run": path.split("/")[-1]})
    assert res.is_success, res.text
    return {"Authorization": "Bearer " + res.json()["token"]}


def signal(task, **kw):
    return {
        **{
            k: task[k]
            for k in (
                "day",
                "version",
                "task_id",
                "code_sha256",
                "params_sha256",
                "model_sha256",
            )
        },
        "weights": {A: 0.5},
        **kw,
    }


@pytest.mark.usefixtures("researchers")
def test_agent_isolation_and_restart(site, monkeypatch):
    from server import automation, store, studio

    a, b, m, body = clients(site)
    clock(monkeypatch)
    monkeypatch.setenv("BOND_DISABLE_WASI", "1")
    grant(m, local=True, observe=True, auto=True)
    assert (
        a.post(
            VER,
            json={
                **body,
                "manifest": {
                    **body["manifest"],
                    "mode": "B",
                    "model": {"sha256": local.sha("model")},
                },
            },
        ).status_code
        == 422
    )
    v = ready(a, b_payload(body))
    assert "source" not in a.get(VER + "/" + v["id"]).json()["manifest"]
    path, book = deploy(a, v)
    hdr = agent_header(a, path)
    assert a.get(VER, headers=hdr).status_code == 403
    assert b.get(path + "/task").status_code == 403
    assert a.post(path + "/signals", json={}).status_code == 422
    task = a.get(path + "/task", headers=hdr).json()
    assert task and task["version"] == v["id"], task

    def submit(**kw):
        return a.post(path + "/signals", headers=hdr, json=signal(task, **kw))

    for field in ("task_id", "params_sha256", "code_sha256", "model_sha256", "version"):
        assert submit(**{field: "0" * 64}).status_code == 409
    assert submit(day=D[1]).status_code == 409
    for weights in ({A: -1}, {A: True}, {A: 0.8, B: 0.3}, {"511111": 0.1}):
        assert submit(weights=weights).status_code == 422
    res = submit()
    assert res.is_success, res.text
    assert res.json()["state"] == "locked"
    assert not a.get(path + "/task", headers=hdr).json()
    store.engine.dispose()
    studio.recover()
    assert submit().json() == res.json()
    assert submit(weights={A: 0.2}).status_code == 409
    clock(monkeypatch, 1)
    bars = make([100, 105])
    bars[1].update(o=101, l=101)
    publish({A: bars, B: make([100, 100])})
    automation.sweep()
    automation.sweep()
    assert submit().json() == res.json()
    after = a.get(path).json()
    assert len(after["series"]) == 2 and len(after["decisions"]) == 1
    p = after["series"][-1]
    assert p["nav"] == 101994.95 and p["fees"] == 5.05 and len(p["orders"]) == 1
    assert len(a.get(f"/api/etf-paper/{book}").json()["ledger"]["orders"]) == 1
    assert a.get(path + "/task", headers=hdr).json()["day"] == D[1]
    grant(m, research=False)
    assert a.get(path + "/task", headers=hdr).status_code == 401
    assert submit().status_code == 401
    grant(m, local=True, auto=True)
    assert a.get(path + "/task", headers=hdr).status_code == 401
    assert a.get(path).json()["series"] == after["series"]


@pytest.mark.skipif(not local.runner.available(), reason="WASI image is optional")
@pytest.mark.usefixtures("researchers")
def test_switch_and_offline_settlement(site, monkeypatch):
    from server import automation

    a, _, _, body = clients(site)
    clock(monkeypatch)
    hosted = ready(a, body)
    body["request_id"] = "local-b02"
    bv = ready(a, b_payload(body))
    path, book = deploy(a, hosted, action="observe")
    automation.sweep()
    assert a.get(path).json()["decisions"][0]["state"] == "observed"

    def control(url, op, key):
        r = a.post(url + "/state", json={"action": op, "request_id": key})
        assert r.is_success, r.text

    control(path, "pause", "pause-001")
    localpath, _ = deploy(a, bv, "switch-01", book=book, replace=path.split("/")[-1])
    assert a.get(path).json()["state"] == "stopped"
    hdr = agent_header(a, localpath)

    def task():
        return a.get(localpath + "/task", headers=hdr)

    # Observed day cannot turn into a second decision.
    assert not task().json()
    clock(monkeypatch, 1)
    publish({A: make([100, 101]), B: make([100, 100])})
    automation.sweep()
    pending = task().json()
    assert pending["day"] == D[1]
    control(localpath, "pause", "pause-002")
    assert not task().json()
    control(localpath, "auto", "resume-01")
    assert (
        a.post(localpath + "/signals", headers=hdr, json=signal(pending)).status_code
        == 409
    )
    # No signal when local machine was offline. Resume on the latest date.
    clock(monkeypatch, 2)
    publish({A: make([100, 101, 102]), B: make([100] * 3)})
    automation.sweep()
    assert a.get(localpath).json()["decisions"][-1]["state"] == "missed"
    assert task().json()["day"] == D[2]
    control(localpath, "pause", "pause-003")
    switched, _ = deploy(
        a, hosted, "switch-02", book=book, replace=localpath.split("/")[-1]
    )
    assert task().status_code == 401
    control(switched, "stop", "stop-001")
    assert a.get(switched).json()["state"] == "stopped"
    assert len(a.get(RUN).json()) == 3


@pytest.mark.usefixtures("researchers")
def test_concurrent_agent_retries(site, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    a, _, _, body = clients(site)
    clock(monkeypatch)
    v = ready(a, b_payload(body))
    path, book = deploy(a, v)
    hdr = agent_header(a, path)
    cmd = signal(a.get(path + "/task", headers=hdr).json())

    def send(_):
        return a.post(path + "/signals", headers=hdr, json=cmd)

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(send, range(4)))
    assert all(r.is_success and r.json() == results[0].json() for r in results)
    assert len(a.get(path).json()["decisions"]) == 1
    assert len(a.get(f"/api/etf-paper/{book}").json()["signals"]) == 1
    assert (
        a.post(
            path + "/state", json={"action": "stop", "request_id": "stop-pending"}
        ).status_code
        == 409
    )


def test_sdk_offline_retry(tmp_path, monkeypatch):
    import httpx

    from hengchuan import Agent, fingerprint

    args = {
        "code": b"source",
        "model": b"model",
        "parameters": {"k": 1},
        "outbox": tmp_path / "pending.json",
    }
    t = {
        "run": "abc",
        "version": "xyz",
        "code_sha256": fingerprint(args["code"]),
        "model_sha256": fingerprint(args["model"]),
        "params_sha256": fingerprint(args["parameters"]),
        "day": D[0],
        "task_id": "key",
    }
    sent = []

    def api(self, path, data=None):
        if data is None:
            return t
        sent.append(data)
        if len(sent) == 1:
            raise httpx.ReadTimeout("response lost")
        return {"state": "locked"}

    monkeypatch.setattr(Agent, "_call", api)

    def agent():
        return Agent("https://example.org", "key", "abc", "xyz")

    with pytest.raises(httpx.ReadTimeout):
        agent().run_once(lambda _: {A: 0.5}, **args)
    assert args["outbox"].exists()
    assert (
        agent().run_once(lambda _: pytest.fail("must reuse pending decision"), **args)[
            "state"
        ]
        == "locked"
    )
    assert sent[0] == sent[1] and not args["outbox"].exists()
    assert b"source" not in str(sent).encode()


@pytest.mark.usefixtures("researchers")
def test_agent_ledger_events_and_retained_history(site, monkeypatch):
    """Independent calculation through purchase, ex-date, split and cash payment."""
    from server import automation

    a, b, _, body = clients(site)
    clock(monkeypatch)
    body["manifest"]["costs"].update(slippage=2, spreadCost=2, minimum=6)
    v = ready(a, b_payload(body))
    path, book = deploy(a, v)
    hdr = agent_header(a, path)
    cmd = signal(a.get(path + "/task", headers=hdr).json(), weights={A: 0.55})
    assert b.post(path + "/signals", json=cmd).status_code == 403
    assert a.post(path + "/signals", headers=hdr, json=cmd).json()["state"] == "locked"

    # Account has 500 shares at 100.03 after lot rounding, plus a minimum fee of 6.
    bars = make([100, 100, 98, 49, 50])
    bars[2].update(cash=2, pay=D[4], f=100 / 98)
    bars[3].update(cash=0, split=2, f=2 * 100 / 98)
    bars[4]["f"] = bars[3]["f"]
    publish({A: bars, B: make([100] * 5)})
    clock(monkeypatch, 4)
    automation.sweep()
    automation.sweep()
    marks = a.get(path).json()["series"]
    assert [p["nav"] for p in marks] == pytest.approx(
        [100000, 99979, 99979, 99979, 100979]
    )
    assert [p["due"] for p in marks] == [0, 0, 1000, 1000, 0]
    assert [p["positions"][A] for p in marks] == [0, 500, 500, 1000, 1000]
    assert marks[-1]["cash"] == pytest.approx(50979)
    assert marks[1]["orders"][0]["impact"] == pytest.approx(15)
    assert marks[-1]["fees"] == 6
    assert a.post(path + "/signals", headers=hdr, json=cmd).is_success
    account = f"/api/etf-paper/{book}"
    revision = a.get(account).json()["revision"]
    assert a.delete(account, params={"version": revision}).is_success
    assert a.get(path).json()["state"] == "stopped"
    assert a.get(path).json()["series"] == marks
    assert a.get(path + "/task", headers=hdr).status_code == 401
    assert a.get(VER + "/" + v["id"]).json()["report"] == body["report"]
    assert b.get(path).status_code == 404
