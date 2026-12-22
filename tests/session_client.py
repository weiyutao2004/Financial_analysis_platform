"""Sign in through the same cookie and workspace flow used by the web client."""

from sqlalchemy import select

from server import accounts, store


def sign_in(client, name="tester", role="both"):
    login = accounts.Login(login=name, password="fixture-password")
    with store.engine.begin() as db:
        if not db.scalar(
            select(accounts.users.c.uid).where(accounts.users.c.login == name)
        ):
            accounts.create(db, login, role)
    result = client.post(
        "/api/login",
        json={"login": name, "password": login.password.get_secret_value()},
        headers={"X-Bond-Desk": "1"},
    )
    assert result.is_success, result.text
    client.headers["X-Workspace"] = result.json()["session"]
    return accounts.sessions[client.cookies.get(accounts.COOKIE)]["scope"]
