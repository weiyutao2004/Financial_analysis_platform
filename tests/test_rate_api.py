from server import advisor, store

pytest_plugins = ("test_workspaces",)


def test_curves_bound_snapshot_and_rights(researchers, monkeypatch):
    anon, new = researchers
    a = new("alice")
    token = a.post(
        "/api/research/v1/tokens", json={"label": "rates", "days": 2}
    ).json()["token"]
    h = {"Authorization": "Bearer " + token}
    m = store.market()
    m.pop("id")
    d, e = "2025-04-02", "2025-04-03"
    code = "BAMLC0A1CAAA"
    m.update(
        tenors=[2, 10],
        series={"cn": {d: [1.1, 1.8], e: [1.2, 1.9]}, "us": {d: [4.2, 4.1]}},
        credit={
            "tenors": [1],
            "series": {
                "AAA": {d: [2.1234], e: [2.2]},
                "国债": {d: [1.6801]},
                "国开债": {d: [1.9]},
            },
        },
        rates={
            "ice": True,
            "reports": {
                code: {
                    "name": "AAA OAS",
                    "unit": "bp",
                    "last": e,
                    "state": "缓存",
                    "source": "公开副本",
                }
            },
            "series": {code: {d: 34.5, e: 36}, "EFFR": {d: 4.35}},
        },
    )
    snap = store.save_market(m)["id"]
    store.save_market({"asof": "2025-06-01"})
    url = f"/api/research/v1/curves?snapshot={snap}&start={d}&end={d}"
    assert anon.get(url).status_code in (401, 403)
    monkeypatch.setenv("BOND_ICE_ENABLED", "1")
    payload = anon.get(url, headers=h).json()
    assert payload["snapshot"] == snap
    assert payload["rows"][d]["US10"] == 4.1
    rates = payload["rates"]
    assert "last" not in rates["catalog"][code]
    for k, x in {
        code: 34.5,
        "CN_10Y_2Y_BP": 70,
        "US_10Y_2Y_BP": -10,
        "US_CN_10Y_BP": 230,
        "CN_AAA_1Y_BP": 44.33,
        "CN_AAA_1Y_CDB_BP": 22.34,
        "USD_CNY": 7.1,
    }.items():
        assert rates["series"][k] == {d: x}
    q = advisor.Question(prompt="查看信用债", topic="bonds", snapshot=snap)
    evidence = advisor.research_data(store.market(snap), q)
    assert "AAA OAS" in str(evidence)
    assert evidence["同期限美债减中债bp"] == {
        "日期": d,
        "期限年": [2, 10],
        "利差": [310, 230],
    }
    monkeypatch.setenv("BOND_ICE_ENABLED", "0")
    assert code not in str(store.market(snap))
    assert "AAA OAS" not in str(advisor.research_data(store.market(snap), q))
    assert code not in anon.get(url, headers=h).text
    assert anon.get(url, headers=h).json()["rates"]["series"]["EFFR"] == {d: 4.35}
    monkeypatch.setenv("BOND_ICE_ENABLED", "1")
    assert code in store.market(snap)["rates"]["series"]


def test_health_admin_only_defaults_restart_and_ice(site, monkeypatch):
    host, new = site
    admin = new("admin")
    user = new("alice")
    url = "/api/admin/rates"
    monkeypatch.setenv("BOND_PUBLIC", "1")
    monkeypatch.delenv("BOND_ICE_ENABLED", raising=False)
    assert host.get(url).status_code == 401
    assert (
        user.get(url).status_code
        == user.post(url + "/run", json={"mode": "fill"}).status_code
        == 403
    )
    assert user.put(url, json={}).status_code == 403
    first = admin.get(url).json()
    assert first["config"] == first["defaults"]
    cfg = first["config"]
    assert (
        not first["ice"]
        and cfg["fred"] == 2
        and cfg["read"] == 30
        and cfg["first"] == 15
    )
    assert sum(r["state"] == "未启用" for r in first["reports"].values()) == 30
    body = {"revision": 0, "config": dict(cfg, ice=True, fred=3, read=36, maxAge=7)}
    assert admin.put(url, json=body).status_code == 422
    body["confirmed"] = True
    saved = admin.put(url, json=body).json()
    assert saved["ice"] and saved["revision"] == 1
    from server import rate_config

    assert rate_config.read()[0].read == 36
    assert admin.put(url, json=body).status_code == 409
    assert (
        admin.put(url, json={"revision": 1, "config": dict(cfg, fred=4)}).status_code
        == 422
    )
    assert (
        admin.put(
            url, json={"revision": 1, "config": dict(cfg, first=120, second=10)}
        ).status_code
        == 422
    )
    assert (
        admin.post(url + "/run", json={"mode": "one", "key": "not-a-key"}).status_code
        == 422
    )
    assert admin.post(url + "/run", json={"mode": "fill"}).is_success
    assert admin.post(url + "/run", json={"mode": "fill"}).status_code == 409
    assert admin.put(url, json={"revision": 1, "config": cfg}).json()["config"] == cfg
