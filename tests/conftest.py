import pytest

from server import oanda


@pytest.fixture(autouse=True)
def offline_practice(monkeypatch, tmp_path):
    """Running the tests must not start a feed with the operator's credentials."""
    monkeypatch.setattr(oanda, "CONFIG", tmp_path / "oanda.enc")
    for key in ("OANDA_API_TOKEN", "OANDA_ACCOUNT_ID", "OANDA_INSTRUMENTS"):
        monkeypatch.delenv(key, raising=False)
