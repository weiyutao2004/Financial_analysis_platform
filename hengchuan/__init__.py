"""Hengchuan Python SDK."""

from hengchuan_core import ENGINE_VERSION
from hengchuan_core import SDK_VERSION as __version__
from hengchuan_core.snapshot import load as load_snapshot

from .client import Agent, Client, ResearchClient, StrategyClient, fingerprint, httpx

__all__ = [
    "ENGINE_VERSION",
    "Agent",
    "ResearchClient",
    "StrategyClient",
    "__version__",
    "fingerprint",
    "httpx",
    "load_snapshot",
]
from .research import Result, backtest, open_result, reproduce
from .verification import compare_reports

__all__ += [
    "Client",
    "Result",
    "backtest",
    "compare_reports",
    "open_result",
    "reproduce",
]
