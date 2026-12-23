"""Upload an existing immutable result. No second backtest or fill algorithm."""

import argparse

import hengchuan as hc


def main():
    p = argparse.ArgumentParser()
    p.add_argument("mode", choices=["A", "B"])
    p.add_argument("--folder", default="reports/latest")
    args = p.parse_args()
    result = hc.open_result(args.folder)
    print(hc.Client.from_env().upload(result, args.mode))


if __name__ == "__main__":
    main()
