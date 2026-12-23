import sys

from hengchuan_core.ledger import Ledger, Strategy

from . import ENGINE_VERSION, __version__


def main():
    if sys.argv[1:] != ["check", __version__, ENGINE_VERSION]:
        raise SystemExit("Expected check SDK_VERSION ENGINE_VERSION")
    terms = Strategy(
        versions={"511090": 1},
        weights={"511090": 50},
        benchmark="511090",
        commission=0,
        spreadCost=0,
        slippage=0,
        participation=100,
    )
    book = Ledger(terms, terms.versions)
    book.pending = ("2025-03-17", {"511090": 0.5})
    book.open(
        "2025-03-18",
        {"511090": {"o": 104, "c": 104, "dividend": 0, "units": 1}},
        {"511090": {"c": 100, "v": 5000}},
    )
    if book.cash != 48000 or book.positions["511090"] != 500:
        raise SystemExit("Ledger check failed")
    print("Hengchuan", __version__, "Engine", ENGINE_VERSION, "OK")


if __name__ == "__main__":
    main()
