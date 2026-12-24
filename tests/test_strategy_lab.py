"""Time isolation, ownership, training and independent CNY ledger examples."""

from math import sin
from statistics import stdev

import pytest
from pydantic import ValidationError
from test_etf import A, B, D, book, make

from server import etf
from server import etf_backtest as bt
from server import etf_features as ft
from server import etf_paper as paper
from server import research_api as research

pytest_plugins = ("test_workspaces",)
BASE = research.PREFIX
PAPER = "/api/etf-paper"


def config(**updates):
    return ft.SampleSet.model_validate(
        {
            "symbol": A,
            "benchmark": B,
            "versions": {A: 1, B: 2},
            "factors": [{"key": "momentum", "window": 3}, {"key": "vol", "window": 5}],
            "train": {"start": D[0], "end": D[74]},
            "validation": {"start": D[75], "end": D[104]},
            "test": {"start": D[105], "end": D[-1]},
            "horizon": 5,
            "embargo": 2,
        }
        | updates
    )


def raw():
    return {
        A: make([100 + sin(i * 0.41) + 0.01 * i for i in range(len(D))]),
        B: make([100 + 0.004 * i for i in range(len(D))]),
    }


def panel():
    return ft.Panel(
        {c: book(bars, c) for c, bars in raw().items()},
        D,
        {d: {"G10": 2 + i * 0.01} for i, d in enumerate(D)},
    )


def test_factor_asof_lag_publication_and_hand_calculation():
    p = panel()
    p.raw(A, D[0]).update(duration=8, published=D[5])
    p.raw(A, D[4]).update(duration=9, published=D[8])
    cfg = config(
        factors=[
            {"key": "momentum", "window": 3},
            {"key": "vol", "window": 3},
            {"key": "G10_d", "window": 3},
            {"key": "duration"},
        ]
    )
    assert ft.features(p, cfg, 5)[-1] is None
    prices = [p.raw(A, D[i])["c"] for i in range(3, 7)]
    assert ft.features(p, cfg, 6) == pytest.approx(
        [
            (prices[-1] / prices[0] - 1) * 100,
            stdev([prices[i] / prices[i - 1] - 1 for i in range(1, 4)])
            * 250**0.5
            * 100,
            3,
            8,
        ]
    )
    assert ft.features(p, cfg, 8)[-1] == 8
    assert ft.features(p, cfg, 9)[-1] == 9
    del p.curves[D[5]]
    assert ft.features(p, cfg, 6)[2] is None
    with pytest.raises(ValidationError):
        ft.Feature(key="G10", lag=0)
    with pytest.raises(ValidationError):
        config(test={"start": D[104], "end": D[-1]})


def test_every_factor_prefix_invariance():
    p = panel()
    for i, d in enumerate(D):
        p.raw(A, d).update(
            duration=3, nav=100, shares=500, ytm=1, convexity=5, published=d
        )
        p.curves[d] = {k: 2 + sin(0.2 * i) for k in ft.CURVES}
    cutoff = 74
    truncated = ft.Panel(
        {
            c: {k: b for k, b in book.items() if k <= D[cutoff]}
            for c, book in p.books.items()
        },
        D[: cutoff + 1],
        {k: v for k, v in p.curves.items() if k <= D[cutoff]},
    )
    for k in ft.CATALOG:
        cfg = config(factors=[{"key": k}])
        assert ft.features(truncated, cfg, cutoff) == ft.features(p, cfg, cutoff)
        assert ft.features(p, cfg, cutoff)[0] is not None, k


def test_open_label_dividend_and_split_and_partitions():
    bars = make([100, 100, 98, 49, 50])
    bars[2].update(cash=2, pay=D[4])
    bars[3].update(cash=0, split=2)
    adjusted = list(book(bars).values())
    assert ft.outcome(adjusted[1:]) == pytest.approx((0.02, 0))
    assert ft.outcome(adjusted[2:])[0] == pytest.approx(100 / 98 - 1)
    cfg = config()
    p = panel()
    for part in ("train", "validation", "test"):
        rows, count = ft.samples(p, cfg, part)
        assert count["boundary"] == 8
        assert rows[-9]["mature"] == rows[-1]["d"]
        for row in rows:
            if row["y"] is not None:
                i = D.index(row["d"])
                assert row["exit"] == D[i + 6] and row["mature"] == D[i + 8] <= str(
                    getattr(cfg, part).end
                )
                r = [p.raw(c, D[i + 6])["o"] / p.raw(c, D[i + 1])["o"] for c in (A, B)]
                assert row["y"] == pytest.approx(r[0] - r[1])


def publish(data):
    obj = etf.read()
    changed = {}
    for c, bars in data.items():
        etf.stage(obj, changed, c, bars, "CSV")
    obj["calendar"] = D
    etf.save(obj, changed)
    return {c: q["version"] for c, q in obj["quotes"].items()}


def account(versions, **kw):
    return {
        "name": "paper",
        "versions": versions,
        "weights": {A: 100},
        "benchmark": A,
        "rule": "fixed",
        "capital": 11000,
        "commission": 0,
        "slippage": 0,
        "spreadCost": 0,
        "minimum": 2,
        "frequency": 100,
    } | kw


def test_private_accounts_and_exact_ledger(site):
    _, new = site
    a, b = new("alice"), new("bob")
    bars = make([100, 100, 98, 49, 50, 51])
    bars[2].update(cash=2, pay=D[4])
    bars[3].update(cash=0, split=2)
    v = publish({A: bars})
    args = account(v)
    r = a.post(PAPER, json=args)
    assert r.status_code == 200, r.text
    path = PAPER + "/" + str(r.json()["id"])
    assert b.get(PAPER).json() == []
    assert b.get(path).status_code == 404
    assert b.post(path, json={"revision": 1, "op": "advance"}).status_code == 404
    assert new("admin").get(path).status_code == 403
    assert (
        a.post(
            path, json={"revision": 1, "op": "manual", "weights": {A: 120}}
        ).status_code
        == 422
    )
    assert a.post(path, json={"revision": 1, "op": "rule"}).is_success
    assert a.post(path, json={"revision": 1, "op": "advance"}).status_code == 409
    assert a.post(path, json={"revision": 2, "op": "rule"}).status_code == 422
    r = a.post(path, json={"revision": 2, "op": "advance", "steps": 4}).json()
    assert [m["nav"] for m in r["series"]] == [11000, 10998, 10998, 10998, 11198]
    assert [m["cash"] for m in r["series"]] == [11000, 998, 998, 998, 1198]
    assert [m["due"] for m in r["series"]] == [0, 0, 200, 200, 0]
    assert r["ledger"]["income"] == 200 and r["ledger"]["positions"][A] == 200
    args.pop("name")
    original = bt.simulate(bt.Strategy(**args), {A: book(bars)}, D[:5], {})
    assert original["orders"] == r["ledger"]["orders"]
    assert [m["nav"] for m in original["series"]] == [m["nav"] for m in r["series"]]
    assert a.post(
        path, json={"revision": 3, "op": "manual", "weights": {A: 0}}
    ).is_success
    r = a.post(path, json={"revision": 4, "op": "advance"}).json()
    assert r["ledger"]["positions"][A] == 0 and r["ledger"]["fees"] == 4
    assert r["series"][-1]["pnl"] == 396
    assert a.post(path, json={"revision": 5, "op": "advance"}).status_code == 422


@pytest.mark.usefixtures("researchers")
def test_research_token_scope(site):
    host, new = site
    v = publish(raw())
    a, b, admin = new("alice"), new("bob"), new("admin")
    token = a.post(BASE + "/tokens", json={"label": "local"}).json()["token"]
    auth = {"Authorization": "Bearer " + token}
    assert set(a.get(BASE + "/tokens").json()[0]) == {"id", "expires", "label"}
    tid = a.get(BASE + "/tokens").json()[0]["id"]
    assert b.delete(BASE + f"/tokens/{tid}").status_code == 404
    assert b.get(BASE + "/tokens").json() == []
    assert host.get(BASE + "/datasets", headers=auth).is_success
    assert host.get(BASE + "/experiments", headers=auth).status_code == 403
    assert host.get(PAPER, headers=auth).status_code in (401, 403)
    assert (
        host.post(BASE + "/tokens", headers=auth, json={"label": "bad"}).status_code
        == 403
    )
    assert admin.get(BASE + "/experiments").status_code == 403
    spec = host.get(BASE + "/openapi.json", headers=auth).json()
    assert all(p.startswith(BASE + "/") for p in spec["paths"])
    assert (
        len(
            host.get(
                BASE + f"/bars?code={A}&version={v[A]}&end={D[2]}", headers=auth
            ).json()["rows"]
        )
        == 3
    )
    assert a.delete(BASE + f"/tokens/{tid}").is_success
    assert host.get(BASE + "/datasets", headers=auth).status_code == 401
    assert a.post(BASE + "/experiments", json={}).status_code in (404, 405)
    assert not any("experiments" in p or "jobs" in p for p in spec["paths"])


def test_late_order_never_backfills_and_gaps_hold(site, monkeypatch):
    _, new = site
    a = new("alice")
    v = publish({A: make([100] * 5)})
    row = a.post(PAPER, json=account(v, mode="daily")).json()
    path = PAPER + f"/{row['id']}"
    monkeypatch.setattr(paper.accounts, "now", lambda: D[5] + "T01:15:00+00:00")
    a.post(path, json={"op": "rule", "revision": 1}).raise_for_status()
    publish({A: make([100] * 6) + make([100] * 8)[7:]})
    r = a.post(path, json={"op": "advance", "revision": 2}).json()
    assert r["day"] == D[5] and D[6] in r["hold"]
    assert not r["ledger"]["orders"] and r["signals"][0]["state"] == "expired"
    publish({A: make([100] * 8)})
    r = a.post(path, json={"op": "advance", "revision": 3}).json()
    assert not r["hold"] and r["day"] == D[7]
    assert r["series"][-1]["nav"] == 11000


@pytest.mark.usefixtures("researchers")
def test_archive_training_only_and_no_cross_source_momentum(site, monkeypatch):
    _, new = site
    short = {c: rows[44:] for c, rows in raw().items()}
    versions = publish(short)
    a, admin = new("alice"), new("admin")
    latest = etf.read()["quotes"]
    for c, bars in raw().items():
        csv = ",OPEN,HIGH,LOW,CLOSE,VOLUME,AMT\n" + "".join(
            ",".join(str(r[k]) for k in ("d", "o", "h", "l", "c", "v", "a")) + "\n"
            for r in bars
        )
        monkeypatch.setattr(
            ft.etf_data, "fetch", lambda url, payload=csv: payload.encode()
        )
        path = f"/api/admin/etf/{c}/research-history"
        assert a.post(path, json={}).status_code == 403
        assert admin.post(path, json={}).json()["matched"] > 10
    cfg = config(archive=True, versions=versions)
    p = ft.panel(cfg)
    assert ft.features(p, cfg, 44) == [None, None]
    assert ft.samples(p, cfg, "train")[1]["proxy"] > 0
    assert not ft.samples(p, cfg, "test")[1]["proxy"]
    assert latest == etf.read()["quotes"]
    assert not ft.panel(config(versions=versions)).raw(A, D[1])
    bars = a.get(BASE + f"/bars?code={A}&version={versions[A]}&as_of={D[46]}").json()
    assert len(bars["rows"]) == 3
    assert (
        bars["publication"]["digest"] == latest[A]["hash"]
        and bars["publication"]["ingested"]
    )


@pytest.mark.usefixtures("researchers")
def test_sdk_permissions_and_asof_disclosure(site, monkeypatch):
    import hengchuan

    host, new = site
    data = raw()
    data[A][0].update(duration=6, published=D[4])
    v = publish(data)
    token = (
        new("alice").post(BASE + "/tokens", json={"label": "Python"}).json()["token"]
    )
    monkeypatch.setenv("HENGCHUAN_URL", "https://testserver")
    monkeypatch.setenv("HENGCHUAN_TOKEN", token)

    def fetch(url, params, headers, **kw):
        return host.get(url, params=params, headers=headers)

    monkeypatch.setattr(hengchuan.httpx, "get", fetch)
    client = hengchuan.ResearchClient.from_env()
    assert client.datasets()["quotes"][A]["version"] == v[A]
    assert len(client.factors()) == len(ft.CATALOG)
    assert "duration" not in client.bars(A, v[A], end=D[3])["rows"][0]
    assert client.bars(A, v[A], end=D[4])["rows"][0]["duration"] == 6
    with pytest.raises(ValueError):
        hengchuan.ResearchClient("http://example.org", token)
