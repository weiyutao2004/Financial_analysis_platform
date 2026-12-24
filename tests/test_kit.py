import hashlib

import pytest
from test_etf import A, B, D
from test_strategy_lab import publish, raw
from test_workstation import grant, plan, poll

import hengchuan as hc
from hengchuan_core.snapshot import thaw
from server import sdk, strategy_runner
from server.install_runtime import RUNTIME

pytest_plugins = ("test_workspaces",)


@pytest.mark.usefixtures("researchers")
def test_snapshot_access_content_and_archive(site, monkeypatch, tmp_path):
    host, new = site
    a = new("alice")
    versions = publish(raw())
    token = a.post("/api/research/v1/tokens", json={"label": "kit"}).json()["token"]
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("HENGCHUAN_TOKEN", raising=False)
    (tmp_path / ".env").write_text(
        f"HENGCHUAN_URL=https://unreachable\nHENGCHUAN_TOKEN={token}\n"
    )
    monkeypatch.setenv("HENGCHUAN_URL", "https://testserver")
    monkeypatch.setattr(
        hc.httpx,
        "get",
        lambda url, params, headers, **kw: host.get(
            url, params=params, headers=headers
        ),
    )
    data = hc.ResearchClient.from_env()
    packet = data.snapshot(A, B, path="data.json")
    assert hc.load_snapshot("data.json") == packet
    assert thaw(packet).days[0] == raw()[A][0]["d"]
    result = a.post("/api/studio", json=plan(versions))
    assert result.is_success, result.text
    job = a.get("/api/studio/" + str(result.json()["id"])).json()
    assert job["plan"]["packet"] == packet["id"]
    monkeypatch.setattr(
        "server.etf_features.panel",
        lambda *a: pytest.fail("archive must not read latest"),
    )
    assert data.snapshot(A, B, versions=versions, ident=packet["id"]) == packet
    packet["data"]["calendar"].pop()
    with pytest.raises(ValueError):
        thaw(packet)


@pytest.mark.usefixtures("researchers")
def test_versioned_kit(site, monkeypatch):
    _, new = site
    a = new("alice")
    path = "/api/sdk/"
    info = a.get(path + "manifest").json()
    assert info["sdk"] == hc.__version__ and info["engine"] == hc.ENGINE_VERSION
    r = a.get(path + "download/" + info["sdk"])
    assert hashlib.sha256(r.content).hexdigest() == info["sha256"]
    assert a.get(path + "download/unknown").status_code == 404
    assert not a.get(path + "compatibility?sdk=0&engine=0").json()["match"]
    assert a.get("/api/local/v1/sdk.zip").content == r.content
    import io
    from zipfile import ZipFile

    with ZipFile(io.BytesIO(r.content)) as tree:
        assert {
            "examples/run_backtest.py",
            "strategies/ridge.py",
            "docs/PythonAPI.md",
            ".env.example",
        }.issubset(tree.namelist())
    with monkeypatch.context() as patch:
        patch.setattr(sdk, "SDK_VERSION", "1.0.1")
        sdk.current.cache_clear()
        try:
            new = a.get(path + "manifest").json()
            assert new["sha256"] != info["sha256"]
            assert a.get(path + "download/" + info["sdk"]).content == r.content
        finally:
            sdk.current.cache_clear()
    assert len(a.get(path + "releases").json()) == 2


SOURCE = """FEATURES=[("momentum",3,0),("relative",7,0),("vol",5,0)]
EVERY=2
def train(ctx):
    return ctx.ridge(*ctx.samples(),alpha=ctx.params["alpha"])
def on_close(ctx):
    print(ctx.day,ctx.predict())
    assert max(ctx.history(ctx.symbol,60,"d"))<=ctx.day
    return ctx.weights({ctx.symbol:ctx.params["weight"] if ctx.predict()>0 else .5})
"""


def prepare(site, tmp_path, monkeypatch, runtime="wasi"):
    _, login = site
    a, m = login("alice"), login("admin")
    grant(m, local=True, python=True, auto=True, observe=True)
    rows = raw()
    rows[A][105]["v"] = 20000
    rows[A][109].update(cash=1.5, pay=D[113])
    rows[A][114].update(split=2, cash=0)
    for bar in rows[A][114:]:
        for k in ("o", "h", "l", "c"):
            bar[k] /= 2
    versions = publish(rows)
    path = tmp_path / "strategy.py"
    path.write_bytes(SOURCE.encode())
    params = {
        "symbol": A,
        "benchmark": B,
        "version": versions[A],
        "benchmark_version": versions[B],
    }
    packet = a.get("/api/research/v1/snapshot", params=params).json()
    monkeypatch.setenv("HENGCHUAN_RUNTIME", str(RUNTIME))
    result = hc.backtest(
        path,
        packet,
        symbol=A,
        benchmark=B,
        train=(D[0], D[74]),
        validation=(D[75], D[104]),
        test=(D[105], D[-1]),
        parameters={"alpha": 2.0, "weight": 0.77},
        runtime=runtime,
        commission=2,
        minimum=5,
        slippage=3,
        spread_cost=2,
        participation=1,
    )
    return a, result


@pytest.mark.skipif(not strategy_runner.available(), reason="requires WASI")
@pytest.mark.usefixtures("researchers")
def test_ide_and_studio_identical(site, tmp_path, monkeypatch):
    a, r = prepare(site, tmp_path, monkeypatch)
    body = r.plan.model_dump(mode="json")
    resp = a.post("/api/studio?run=true", json=body)
    assert resp.is_success, resp.text
    cloud = poll(a, "/api/studio/" + str(resp.json()["id"]))
    assert cloud["status"] == "complete", cloud["error"]
    report = cloud["report"]
    report.pop("overlap")
    assert report == r.report
    assert report["test"]["income"] > 0 and report["trace"]["test"][4]["due"] > 0
    assert report["test"]["orders"][0]["qty"] == 200
    assert report["test"]["fees"] > 0 and report["trace"]["test"][-1]["limited"] > 0


@pytest.mark.usefixtures("researchers")
def test_native_and_reproduce(site, tmp_path, monkeypatch):
    _a, r = prepare(site, tmp_path, monkeypatch, "native")
    out = r.save(tmp_path / "recovery")
    assert (out / "daily.csv").is_file() and (out / "report.html").is_file()
    with pytest.raises(ValueError):
        hc.reproduce(out)
    monkeypatch.setattr(hc.httpx, "get", lambda *a, **kw: pytest.fail("offline"))
    assert hc.reproduce(out, allow_native=True).report == r.report
    with monkeypatch.context() as newer:
        newer.setattr("hengchuan.research.SDK_VERSION", "1.0.1")
        with pytest.raises(ValueError, match="原始 SDK"):
            hc.reproduce(out, allow_native=True)
    assert hc.open_result(out).plan == r.plan
    (out / "strategy.py").write_text("changed")
    with pytest.raises(ValueError):
        hc.reproduce(out, allow_native=True)


@pytest.mark.usefixtures("researchers")
def test_first_difference_exports(site, monkeypatch, tmp_path):
    import json
    from copy import deepcopy

    _, result = prepare(site, tmp_path, monkeypatch, "native")
    r = deepcopy(result.report)
    r["trace"]["test"][3]["x"][2] += 0.01
    r["test"]["signals"][3]["target"][A] = 0.2
    r["test"]["orders"][0]["qty"] -= 100
    r["test"]["orders"][0]["fee"] += 0.01
    r["test"]["series"][12]["nav"] += 1
    diff = hc.compare_reports(r, result.report)
    assert not diff["match"] and diff["first"] == D[106]
    assert diff["counts"] == {"trade": 2, "factors": 1, "account": 1, "signal": 1}
    diff.save(tmp_path)
    assert json.loads((tmp_path / "comparison.json").read_bytes()) == diff
    assert D[108] in (tmp_path / "factor_diff.csv").read_text()
    assert D[106] in (tmp_path / "trade_diff.csv").read_text()
    assert D[117] in (tmp_path / "comparison.html").read_text()


@pytest.mark.skipif(not strategy_runner.available(), reason="requires WASI")
@pytest.mark.usefixtures("researchers")
def test_official_roundtrip_and_scope(site, monkeypatch, tmp_path):
    import json

    from test_local_strategy import ROOT, VER, agent_header

    from server import accounts

    _, login = site
    a, r = prepare(site, tmp_path, monkeypatch)
    b = login("bob")
    monkeypatch.setattr(accounts, "now", lambda: D[-1] + "T08:00:00+00:00")

    def auth(scopes):
        return {
            "Authorization": "Bearer "
            + a.post(ROOT + "/tokens", json={"label": "test", "scopes": scopes}).json()[
                "token"
            ]
        }

    upload = auth(["upload"])
    verify = auth(["upload", "read"])
    read = {
        "Authorization": "Bearer "
        + a.post("/api/research/v1/tokens", json={"label": "data"}).json()["token"]
    }
    for mode in ("A", "B"):
        manifest, report = r.upload_data(mode)
        if mode == "B":
            assert "source" not in manifest
            assert all(
                "model" not in report[p] and "logs" not in report[p]
                for p in ("train", "validation", "test")
            )
            assert "coef" not in json.dumps(report)
        data = {"request_id": "verify-0" + mode, "manifest": manifest, "report": report}
        from copy import deepcopy

        bad = deepcopy(data)
        if mode == "A":
            bad["report"]["test"]["model"]["coef"][0] += 1
        else:
            bad["report"]["validation"]["logs"] = ["private"]
        assert a.post(VER, json=bad, headers=upload).status_code == 422
        response = a.post(VER, json=data, headers=upload)
        assert response.is_success, response.text[:250]
        saved = response.json()
        uri = VER + "/" + saved["id"]
        for hdr in (upload, read):
            assert a.post(uri + "/verify", json={}, headers=hdr).status_code == 403
        assert b.get(uri + "/verification").status_code == 404
        assert b.post(uri + "/verify", json={}).status_code == 404
        resp = a.post(uri + "/verify", json={}, headers=verify)
        assert resp.is_success, resp.text
        diff = resp.json()
        assert diff["match"] and diff["days"] == len(D), str(diff)[:600]
        assert diff["scope"] == ("full" if mode == "A" else "ledger")
        assert a.post(uri + "/verify", json={}).json() == diff
        assert a.get(uri + "/verification").json()["result"] == diff
        assert a.get(uri).json()["report"] == report
        assert a.post(uri + "/freeze", json={"digest": saved["digest"]}).is_success
        run = a.post(
            ROOT + "/runs",
            json={"version": saved["id"], "request_id": "deploy-0" + mode},
        )
        assert run.is_success, run.text
        if mode == "B":
            path = ROOT + "/runs/" + run.json()["id"]
            h = agent_header(a, path)
            assert a.get(uri + "/verification", headers=h).status_code == 403
            assert a.get("/api/research/v1/datasets", headers=h).status_code == 403
            assert a.get(path + "/task", headers=verify).status_code == 403
            assert a.post(uri + "/verify", json={}, headers=h).status_code == 403
            report["trace"]["test"][2]["x"][0] += 1
            data["request_id"] = "changed-factors"
            v = a.post(VER, json=data).json()
            fail = a.post(VER + "/" + v["id"] + "/verify", json={}).json()
            assert not fail["match"] and fail["first"] == D[107]


@pytest.mark.usefixtures("researchers")
def test_credential_center(site):
    from test_local_strategy import ROOT, VER, agent_header, b_payload, clients

    a, b, m, body = clients(site)
    b_payload(body)
    saved = a.post(VER, json=body).json()
    a.post(
        VER + "/" + saved["id"] + "/freeze", json={"digest": saved["digest"]}
    ).raise_for_status()
    run = a.post(
        ROOT + "/runs", json={"version": saved["id"], "request_id": "attach-01"}
    ).json()["id"]
    path = ROOT + "/runs/" + run
    center = ROOT + "/tokens"
    overview = center + "/overview"
    read = "/api/research/v1"
    headers = {
        "hca": agent_header(a, path),
        "hc": {
            "Authorization": "Bearer "
            + a.post(read + "/tokens", json={"label": "read"}).json()["token"]
        },
        "hcs": {
            "Authorization": "Bearer "
            + a.post(center, json={"label": "write", "scopes": ["read"]}).json()[
                "token"
            ]
        },
    }
    assert b.get(overview).json() == [] and m.get(overview).status_code == 403
    routes = {"hc": read + "/datasets", "hcs": VER, "hca": path + "/task"}
    for kind, h in headers.items():
        assert a.get(overview, headers=h).status_code == 403
        for k, route in routes.items():
            assert a.get(route, headers=h).status_code == (200 if kind == k else 403)
    rows = a.get(overview).json()
    assert len(rows) == 3
    for row in rows:
        assert row["last"] and "digest" not in row and "token" not in row
        data = {k: row[k] for k in ("kind", "id")}
        assert b.post(center + "/rotate", json=data).status_code == 404
        h = headers[row["kind"]]
        assert a.post(center + "/rotate", json=data, headers=h).status_code == 403
        token = a.post(center + "/rotate", json=data).json()["token"]
        route = routes[row["kind"]]
        assert a.get(route, headers=h).status_code == 401
        auth = {"Authorization": "Bearer " + token}
        assert a.get(route, headers=auth).status_code == 200
        prefix = read if row["kind"] == "hc" else ROOT
        assert a.delete(prefix + "/tokens/" + row["id"]).is_success
        assert a.get(route, headers=auth).status_code == 401
