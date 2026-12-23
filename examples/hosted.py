"""Confirm the reviewed digest explicitly. Creates an observation-only deployment."""

import argparse

import hengchuan as hc

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("version_id")
    parser.add_argument("reviewed_digest")
    args = parser.parse_args()
    client = hc.StrategyClient.from_env()
    v = client.version(args.version_id)
    if v["digest"] != args.reviewed_digest:
        raise ValueError("Review the version first")
    client.freeze(v)
    print(client.deploy(v["id"], request_id="observe-" + v["id"], action="observe"))
