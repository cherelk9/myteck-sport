"""Consistent serialization for m_sports_model_state values."""
import json
from typing import Any


def serialize_state_value(value: Any) -> str:
    """Keep scalar strings plain; encode structured values as compact JSON."""
    if isinstance(value, str):
        return value
    return json.dumps(value, separators=(",", ":"), allow_nan=False)
