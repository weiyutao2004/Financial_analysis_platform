"""Read-only v1 client. Copy this file and install httpx for use outside the app."""

import os
from urllib.parse import urlsplit

import httpx


class ResearchClient:
    def __init__(self, url: str, token: str):
        site = urlsplit(url)
        if not site.hostname or site.username or site.query or site.fragment:
            raise ValueError("Use the base URL without query parameters or credentials")
        local = site.hostname in ("localhost", "127.0.0.1", "::1")
        if site.scheme != "https" and not (local and site.scheme == "http"):
            raise ValueError("HTTPS required outside localhost")
        if not token:
            raise ValueError("Missing research token")
        self._url = url.rstrip("/") + "/api/research/v1/"
        self._token = token

    @classmethod
    def from_env(cls):
        return cls(os.environ["HENGCHUAN_URL"], os.environ["HENGCHUAN_TOKEN"])

    def _get(self, path, **params):
        response = httpx.get(
            self._url + path,
            params={k: v for k, v in params.items() if v is not None},
            headers={"Authorization": "Bearer " + self._token},
            follow_redirects=False,
            timeout=30,
        )
        response.raise_for_status()
        return response.json()

    def datasets(self):
        return self._get("datasets")

    def factors(self):
        return self._get("factors")

    def bars(self, code, version, start=None, end=None):
        return self._get("bars", code=code, version=version, start=start, end=end)

    def curves(self, snapshot, start=None, end=None):
        return self._get("curves", snapshot=snapshot, start=start, end=end)

    def archive(self, code, start=None, end=None):
        return self._get("archive", code=code, start=start, end=end)
