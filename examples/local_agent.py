"""Run from the same private directory used for local_upload.py B --upload."""

import json
import sys
from pathlib import Path

from hosted import score

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from hengchuan import Agent, ResearchClient


def main():
    agent = Agent.from_env()
    research = ResearchClient.from_env()
    folder = Path(agent.version)
    code = (HERE / "hosted.py").read_bytes()
    model = (folder / "model.json").read_bytes()
    params = json.loads((folder / "params.json").read_text(encoding="utf-8"))
    symbol = (folder / "symbol.txt").read_text(encoding="utf-8")

    def decide(task):
        bars = research.bars(symbol, task["versions"][symbol], end=task["day"])
        rows = bars["rows"][-6:]
        if (
            len(rows) < 6
            or rows[-1]["d"] != task["day"]
            or any(r["flags"] for r in rows)
            or any(d >= rows[0]["d"] for d in bars["gaps"])
        ):
            return None
        return score(symbol, [r["total"] for r in rows], params, json.loads(model))

    agent.serve(
        decide,
        code=code,
        model=model,
        parameters=params,
        outbox=folder / (agent.run + ".pending.json"),
    )


if __name__ == "__main__":
    main()
