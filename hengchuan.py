"""Research and simulation API clients. Copy this file and install httpx for use outside the app."""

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


def fingerprint(data):
    """SHA-256 over exact bytes, or the canonical JSON representation of parameters."""
    import hashlib
    import json

    raw = (
        data
        if isinstance(data, bytes)
        else json.dumps(
            data, sort_keys=True, separators=(",", ":"), allow_nan=False
        ).encode()
    )
    return hashlib.sha256(raw).hexdigest()


class _LocalClient(ResearchClient):
    def __init__(self, url, token):
        super().__init__(url, token)
        self._url = url.rstrip("/") + "/api/local/v1/"

    def _call(self, path, data=None):
        resp = httpx.request(
            "GET" if data is None else "POST",
            self._url + path,
            headers={"Authorization": "Bearer " + self._token, "X-Bond-Desk": "1"},
            **({} if data is None else {"json": data}),
            timeout=90,
            follow_redirects=False,
        )
        resp.raise_for_status()
        return resp.json()


class StrategyClient(_LocalClient):
    @classmethod
    def from_env(cls):
        return cls(os.environ["HENGCHUAN_URL"], os.environ["HENGCHUAN_STRATEGY_TOKEN"])

    def upload(self, manifest, report, *, request_id):
        if manifest["mode"] == "B" and "source" in manifest:
            raise ValueError("Do not send source in local execution mode")
        return self._call(
            "versions",
            {"manifest": manifest, "report": report, "request_id": request_id},
        )

    def versions(self):
        return self._call("versions")

    def version(self, ident):
        return self._call("versions/" + ident)

    def freeze(self, version):
        return self._call(
            "versions/" + version["id"] + "/freeze", {"digest": version["digest"]}
        )

    def deploy(self, version, *, request_id, action="observe", book=None, **options):
        return self._call(
            "runs",
            {
                "version": version,
                "request_id": request_id,
                "action": action,
                "book": book,
                **options,
            },
        )

    def runs(self):
        return self._call("runs")

    def run(self, ident):
        return self._call("runs/" + ident)

    def control(self, ident, action, *, request_id):
        return self._call(
            "runs/" + ident + "/state", {"action": action, "request_id": request_id}
        )


class Agent(_LocalClient):
    """Only the frozen fingerprints and target weights leave this machine."""

    def __init__(self, url, token, run, version):
        super().__init__(url, token)
        self.run = run
        self.version = version

    @classmethod
    def from_env(cls):
        return cls(
            os.environ["HENGCHUAN_URL"],
            os.environ["HENGCHUAN_AGENT_TOKEN"],
            os.environ["HENGCHUAN_RUN"],
            os.environ["HENGCHUAN_VERSION"],
        )

    def task(self):
        return self._call("runs/" + self.run + "/task")

    def submit(self, task, weights, *, code, model, parameters):
        check = {
            "version": self.version,
            "code_sha256": fingerprint(code),
            "params_sha256": fingerprint(parameters),
            "model_sha256": fingerprint(model),
        }
        if task["run"] != self.run or any(task[k] != v for k, v in check.items()):
            raise ValueError("Local files or parameters differ from the frozen version")
        return self._call(
            "runs/" + self.run + "/signals",
            {
                **check,
                "task_id": task["task_id"],
                "day": task["day"],
                "weights": weights,
            },
        )

    def run_once(self, decide, *, code, model, parameters, outbox):
        """Persist the exact decision before POST. One private path per Agent."""
        import json
        from pathlib import Path

        path = Path(outbox)
        files = {"code": code, "model": model, "parameters": parameters}
        if path.exists():
            item = json.loads(path.read_text(encoding="utf-8"))
        else:
            task = self.task()
            if not task:
                return None
            item = {"task": task, "weights": decide(task)}
            tmp = path.with_suffix(".tmp")
            with tmp.open("w", encoding="utf-8") as stream:
                json.dump(item, stream, allow_nan=False)
                stream.flush()
                os.fsync(stream.fileno())
            tmp.replace(path)
        try:
            result = self.submit(item["task"], item["weights"], **files)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 409:
                # Superseded or expired. Preserve the rejected decision for review.
                path.replace(
                    path.with_suffix("." + item["task"]["task_id"] + ".rejected")
                )
            raise
        path.unlink()
        return result

    def serve(self, decide, *, interval=60, **options):
        """Poll with bounded retries. Stop on invalid credentials or local changes."""
        import logging
        import time

        while True:
            try:
                result = self.run_once(decide, **options)
                if result:
                    logging.getLogger(__name__).info(
                        "Decision %s %s", result["day"], result["state"]
                    )
            except httpx.TransportError:
                logging.getLogger(__name__).warning("Network unavailable, retrying")
            except httpx.HTTPStatusError as exc:
                code = exc.response.status_code
                if code not in (409, 429) and code < 500:
                    raise
                logging.getLogger(__name__).warning(
                    "HTTP %s, check the task or outbox", code
                )
            time.sleep(max(5, interval))
