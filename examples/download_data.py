"""Run commands from the extracted Kit root."""

from pathlib import Path

import hengchuan as hc


def download(symbol="511090", benchmark="511360"):
    directory = Path("data")
    directory.mkdir(exist_ok=True)
    data = hc.ResearchClient.from_env()
    catalog = data.datasets()
    snapshots = catalog["snapshots"]
    versions = {k: catalog["quotes"][k]["version"] for k in (symbol, benchmark)}
    packet = data.snapshot(
        symbol,
        benchmark,
        versions=versions,
        snapshot=snapshots[0]["id"] if snapshots else None,
        path=directory / "snapshot.json",
    )
    print("Snapshot", packet["id"], versions)
    return packet


if __name__ == "__main__":
    download()
