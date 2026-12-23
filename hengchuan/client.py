"""Read-only market client, scoped strategy management and Agent transport."""

import json
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from hengchuan_core.snapshot import thaw

from .config import require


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
        return cls(*require("TOKEN"))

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

    def snapshot(
        self, symbol, benchmark, *, versions=None, snapshot=None, ident=None, path=None
    ):
        if versions is None:
            quotes = self.datasets()["quotes"]
            versions = {s: quotes[s]["version"] for s in (symbol, benchmark)}
        packet = self._get(
            "snapshot",
            symbol=symbol,
            benchmark=benchmark,
            version=versions[symbol],
            benchmark_version=versions[benchmark],
            snapshot=snapshot,
            ident=ident,
        )
        thaw(packet)
        if (
            ident
            and ident != packet["id"]
            or versions != packet["data"]["versions"]
            or snapshot != packet["data"]["snapshot"]
        ):
            raise ValueError("服务器返回的快照与请求不一致")
        if path:
            Path(path).write_text(json.dumps(packet, allow_nan=False), encoding="utf-8")
        return packet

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
            timeout=260 if path.endswith("/verify") else 90,
            follow_redirects=False,
        )
        resp.raise_for_status()
        return resp.json()


class StrategyClient(_LocalClient):
    @classmethod
    def from_env(cls):
        return cls(*require("STRATEGY_TOKEN"))

    def upload(self, manifest, report, *, request_id):
        if manifest["mode"] == "B" and "source" in manifest:
            raise ValueError("Do not send source in local execution mode")
        return self._call(
            "versions",
            {"manifest": manifest, "report": report, "request_id": request_id},
        )

    def verify(self, ident):
        from .verification import Comparison

        return Comparison(self._call("versions/" + ident + "/verify", {}))

    def verification(self, ident):
        return self._call("versions/" + ident + "/verification")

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
        return cls(*require("AGENT_TOKEN", "RUN", "VERSION"))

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
        import os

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

    def follow(self, result, *, outbox, interval=60, once=False):
        """Run the same on_close for each assigned live date with a fresh guest."""
        from hengchuan_core.engine import Spec, decision, local_config

        from .runtime import adapter

        p = result.plan
        model = result.report["validation"]["model"]
        meta = result.report["provenance"]

        def decide(task):
            if (
                task["version"] != self.version
                or task["code_sha256"] != fingerprint(p.source.encode())
                or task["params_sha256"] != fingerprint(p.parameters)
                or task["model_sha256"] != fingerprint(model)
            ):
                raise ValueError("本地文件与实测版本不同")
            packet = ResearchClient.from_env().snapshot(
                p.symbol,
                p.benchmark,
                versions=task["versions"],
                snapshot=task["snapshot"],
            )
            panel = thaw(packet)
            i = panel.days.index(task["day"])
            with adapter(meta["runtime"])(lambda: None) as vm:
                spec = Spec.model_validate(vm.ask(source=p.source))
                if spec.model_dump(mode="json") != meta["spec"]:
                    raise ValueError("策略声明已改变")
                return decision(
                    vm,
                    panel,
                    local_config(p, spec),
                    i,
                    model,
                    task["portfolio"],
                    params=p.parameters,
                )

        opts = {
            "code": p.source.encode(),
            "parameters": p.parameters,
            "model": model,
            "outbox": outbox,
        }
        if once:
            return self.run_once(decide, **opts)
        return self.serve(decide, interval=interval, **opts)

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


class Client:
    """Lazy credentials. Offline backtests and research-only users need no write access."""

    @classmethod
    def from_env(cls):
        return cls()

    @property
    def data(self):
        return ResearchClient.from_env()

    @property
    def strategy(self):
        return StrategyClient.from_env()

    def upload(self, result, mode, *, request_id=None):
        manifest, report = result.upload_data(mode)
        return self.strategy.upload(
            manifest, report, request_id=request_id or fingerprint([manifest, report])
        )

    def verify(self, version):
        return self.strategy.verify(
            version if isinstance(version, str) else version["id"]
        )
