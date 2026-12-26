"""Read a public rates panel with a read-only research token."""

import argparse

from hengchuan import ResearchClient


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=int)
    parser.add_argument("--start")
    parser.add_argument("--end")
    parser.add_argument("--code", help="Leave blank to list the snapshot catalog.")
    args = parser.parse_args()
    client = ResearchClient.from_env()
    snapshot = args.snapshot
    if snapshot is None:
        snapshots = client.datasets()["snapshots"]
        if not snapshots:
            raise SystemExit("No market snapshots. Ask the administrator to sync.")
        snapshot = snapshots[0]["id"]
    response = client.curves(snapshot, start=args.start, end=args.end)
    if "rates" not in response:
        raise SystemExit("Rates require a v0.22 or newer server.")
    panel = response["rates"]
    print("Snapshot", snapshot, response["asof"])
    if not args.code:
        for code, info in panel["catalog"].items():
            print(code, info["name"], info["unit"], len(panel["series"][code]))
        return
    obs = panel["series"].get(args.code)
    if not obs:
        raise SystemExit("No data for this code and period in the selected snapshot.")
    info = panel["catalog"][args.code]
    print(args.code, info["name"], info["unit"])
    for d, x in sorted(obs.items()):
        print(d, x)


if __name__ == "__main__":
    main()
