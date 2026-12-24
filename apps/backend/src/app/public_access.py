"""Which teams and flows anyone may use without signing in.

Public chat (the customer chat page and the embed) and inbound email reach a
team or flow by its slug. Only published ones a workspace admin opened to the
public answer; the rest are "not found", the same as a slug that doesn't exist.
"""

from __future__ import annotations

from typing import Any


def is_public(config: Any) -> bool:
    return (
        config is not None
        and config.published_version_id is not None
        and bool(getattr(config, "public_access", False))
    )
