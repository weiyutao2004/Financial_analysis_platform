"""Trusted B-mode strategy. One process and one outbox per run."""

import argparse
from pathlib import Path

import hengchuan as hc

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--folder", default="reports/latest")
    args = parser.parse_args()
    agent = hc.Agent.from_env()
    result = hc.open_result(args.folder)
    print(
        agent.follow(
            result,
            outbox=Path(args.folder) / (agent.run + ".pending.json"),
            once=args.once,
        )
    )
