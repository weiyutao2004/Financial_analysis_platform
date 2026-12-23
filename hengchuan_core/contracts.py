from datetime import date
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class Input(BaseModel):
    model_config = ConfigDict(
        extra="forbid", allow_inf_nan=False, str_strip_whitespace=True
    )


Factor = Literal[
    "G1", "G3", "G5", "G10", "G30", "C1", "C10", "Slope", "AAA", "AAA-G", "AA-G"
]


class Selection(Input):
    versions: dict[str, int] = Field(min_length=1, max_length=8)
    snapshot: int | None = Field(None, ge=1, le=2147483647)
    start: date | None = None
    end: date | None = None
