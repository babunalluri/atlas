"""Default branding applied to newly created tenants."""

from __future__ import annotations

from typing import Any

DEFAULT_BRANDING: dict[str, Any] = {
    "primaryColor": "#0f766e",
    "accentColor": "#5eead4",
    "tagline": "AI agents for your customers",
}


def default_branding(overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    return {**DEFAULT_BRANDING, **(overrides or {})}
