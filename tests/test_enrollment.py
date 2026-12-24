from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import select
from test_workspaces import PWD

from server import accounts, store, studio

pytest_plugins = ("test_workspaces",)
ACCESS = "/api/research-access"
INV = "/api/admin/invites"


def register(client, login="visitor", **args):
    resp = client.post("/api/register", json=dict(login=login, password=PWD, **args))
    assert resp.is_success, resp.text
    assert resp.json()["role"] == "user"
    client.headers["X-Workspace"] = resp.json()["session"]
    return client


def test_optional_code_and_legacy_upgrade(site):
    host, new = site
    admin = new("admin")
    assert (
        host.post(
            "/api/register", json={"login": "bad", "password": PWD, "role": "admin"}
        ).status_code
        == 422
    )
    a = register(host)
    assert not a.get("/api/studio/access").json()["research"]
    code = admin.post(INV, json={}).json()["code"]
    row = admin.get(INV).json()[0]
    with store.engine.begin() as db:
        db.execute(accounts.benefits.delete())
    assert a.post(ACCESS + "/redeem", json={"code": code}).status_code == 422
    assert admin.post(INV + "/" + row["id"] + "/upgrade", json={}).is_success
    assert a.post(ACCESS + "/redeem", json={"code": code}).is_success
    assert all(
        a.get("/api/studio/access").json()[k]
        for k in ["research", "local", "python", "auto", "observe"]
    )
    assert new("bob").post(ACCESS + "/redeem", json={"code": code}).status_code == 422
    assert admin.get(INV).json()[0]["usage"] == "redeem"


def test_invited_registration_atomic(site):
    host, new = site
    admin = new("admin")
    code = admin.post(INV, json={}).json()["code"]
    for login, value, status in [("alice", code, 409), ("visitor", "bad", 401)]:
        assert (
            host.post(
                "/api/register", json={"login": login, "password": PWD, "code": value}
            ).status_code
            == status
        )
    register(host, code=code)
    assert host.get("/api/studio/access").json()["auto"]
    assert admin.get(INV).json()[0]["usage"] == "register"
    assert host.get(INV).status_code == 403


def test_basic_account_boundaries(site):
    host, _new = site
    a = register(host)
    for path in (
        "studio",
        "studio/drafts",
        "sdk/manifest",
        "sdk/download/1.0.0",
        "local/v1/sdk.zip",
        "local/v1/tokens/overview",
        "local/v1/versions",
        "local/v1/runs",
        "research/v1/datasets",
        "research/v1/bars",
        "research/v1/snapshot",
        "research/v1/factors",
    ):
        assert a.get("/api/" + path).status_code == 403, path
    for path in (
        "local/v1/tokens",
        "research/v1/tokens",
        "studio",
        "studio?run=true",
        "local/v1/versions",
        "local/v1/runs",
        "research/v1/features",
    ):
        assert a.post("/api/" + path, json={}).status_code == 403, path
    assert a.put("/api/studio/drafts?revision=0", json={}).status_code == 403
    for path in ("etf-paper/datasets", "etf-paper", "market/latest", "studio/access"):
        assert a.get("/api/" + path).is_success, path
    assert a.post("/api/admin/strategy", json={}).status_code == 403


def test_review_and_revocation(site):
    host, new = site
    a = register(host)
    ops = new("admin")
    path = "/api/admin/research-requests"
    assert a.get(path).status_code == 403
    for _ in range(2):
        assert (
            a.post(ACCESS + "/apply", json={"reason": "sample"}).json()["status"]
            == "pending"
        )
    [req] = ops.get(path).json()
    uri = path + "/" + req["id"]
    assert a.post(uri, json={"approve": True}).status_code == 403
    assert ops.post(uri, json={"approve": True}).is_success
    assert ops.post(uri, json={"approve": True}).status_code == 409
    log = "/api/admin/security-events"
    assert a.get(log).status_code == 403
    audit = ops.get(log).json()
    assert audit[0]["login"] == "admin" and audit[0]["member"] == "visitor"
    assert set(audit[0]) == {"login", "member", "stamp", "event"}
    assert audit[0]["event"] == "research-approve"
    token = a.post("/api/research/v1/tokens", json={"label": "read"}).json()["token"]
    endpoint = "/api/research/v1/datasets"
    h = {"Authorization": "Bearer " + token}
    assert a.get(endpoint, headers=h).is_success
    api = "/api/local/v1/"
    key = a.post(api + "tokens", json={"scopes": ["read"], "label": "sdk"}).json()[
        "token"
    ]
    agent = {"Authorization": "Bearer " + key}
    assert a.get(api + "versions", headers=agent).is_success
    grant = "/api/admin/strategy"
    row = next(r for r in ops.get(grant).json()["members"] if r["login"] == "visitor")
    assert row["origin"] == "public" and row["rights"]["local"]
    body = {
        "login": "visitor",
        "created": row["created"],
        "rights": {"research": False, "python": True},
    }
    assert ops.post(grant, json=body).is_success
    assert a.get(endpoint, headers=h).status_code == 401
    assert a.get(api + "versions", headers=agent).status_code == 401
    assert a.get("/api/studio/drafts").status_code == 403
    assert a.post(ACCESS + "/apply", json={}).is_success
    [req] = ops.get(path).json()
    assert ops.post(path + "/" + req["id"], json={"approve": False}).is_success
    assert a.get("/api/studio/access").json()["application"]["status"] == "denied"
    assert a.post(ACCESS + "/apply", json={}).status_code == 429
    body["rights"] = {"research": True, "python": True}
    assert ops.post(grant, json=body).is_success
    assert a.get("/api/studio/drafts").is_success
    assert a.get(endpoint, headers=h).status_code == 401
    assert a.get(api + "versions", headers=agent).status_code == 401


def test_register_and_redeem_share_one_use(site):
    host, new = site
    member, admin = new("alice"), new("admin")
    code = admin.post(INV, json={}).json()["code"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        redeem = pool.submit(member.post, ACCESS + "/redeem", json={"code": code})
        register = pool.submit(
            host.post,
            "/api/register",
            json={"login": "visitor", "password": PWD, "code": code},
        )
        used, signed = redeem.result(), register.result()
    assert (used.status_code, signed.status_code) in ((422, 200), (200, 401))
    assert member.get("/api/studio/access").json()["research"] == used.is_success
    row = admin.get(INV).json()[0]
    assert row["usage"] == ("redeem" if used.is_success else "register")
    assert row["login"] == ("alice" if used.is_success else "visitor")
    with store.engine.connect() as db:
        assert (
            bool(
                db.scalar(
                    select(accounts.users.c.uid).where(
                        accounts.users.c.login == "visitor"
                    )
                )
            )
            == signed.is_success
        )


def test_existing_grants_and_expiry(site):
    _, new = site
    with store.engine.begin() as db:
        for name, expires in [("alice", 0), ("bob", 1)]:
            uid = db.scalar(
                select(accounts.users.c.uid).where(accounts.users.c.login == name)
            )
            db.execute(
                studio.grants.insert().values(
                    owner=uid, settings={"python": True, "daily": 4, "expires": expires}
                )
            )
    a, b = new("alice"), new("bob")
    policy = a.get("/api/studio/access").json()
    assert policy["research"] and policy["python"] and policy["daily"] == 4
    assert not any(policy[k] for k in ("local", "observe", "auto"))
    assert a.get("/api/studio/drafts").is_success
    assert not b.get("/api/studio/access").json()["research"]
    assert b.get("/api/studio/drafts").status_code == 403
