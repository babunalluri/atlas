"""Features a platform admin can turn off for one organization.

Everything is on unless a platform admin turns it off. A feature that is off is refused
both on its pages (the API answers 403) and at run time, so a team built before the
switch can't keep using it. A change reaches every server within ``CACHE_SECONDS``.
"""

from __future__ import annotations

import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from app.core.logging import get_logger

logger = get_logger(__name__)
CACHE_SECONDS = 30.0
OFF_MESSAGE = "{label} is turned off for this organization"


@dataclass(frozen=True, slots=True)
class Feature:
    key: str
    label: str
    hint: str
    # API paths that belong to the feature (refused while it is off).
    prefixes: tuple[str, ...]
    # Paths under those prefixes that stay open (pickers other pages use).
    open_paths: tuple[str, ...] = ()


FEATURES: dict[str, Feature] = {
    feature.key: feature
    for feature in (
        Feature(
            "integrations",
            "Integrations",
            "People connect apps (Gmail, Outlook, LinkedIn) and agents use them.",
            ("/admin/integrations", "/api/me/integrations", "/api/integrations"),
        ),
        Feature(
            "python_tools",
            "Custom Python tools",
            "Editable and custom Python tools run in the sandbox.",
            ("/admin/tool-assist",),
        ),
        Feature(
            "storages",
            "Storages",
            "Workspace databases that agents, teams and Python tools use by name.",
            ("/admin/storages",),
        ),
        Feature(
            "memory",
            "Memory",
            "Shared memory groups that agents and teams learn into and recall from.",
            ("/admin/memory", "/api/me/memory"),
            ("/admin/memory/dropdown",),
        ),
    )
}


def is_on(features: Mapping[str, Any] | None, key: str) -> bool:
    return (features or {}).get(key, True) is not False


def clean(values: Mapping[str, Any]) -> dict[str, bool]:
    """Only known switches, stored as on/off."""
    unknown = sorted(set(values) - set(FEATURES))
    if unknown:
        raise ValueError(f"Unknown features: {', '.join(unknown)}")
    if any(not isinstance(value, bool) for value in values.values()):
        raise ValueError("Features are switched on or off (true or false)")
    return dict(values)


def refused_feature(features: Mapping[str, Any] | None, path: str) -> Feature | None:
    """The switched-off feature this API path belongs to, if any."""
    for feature in FEATURES.values():
        if is_on(features, feature.key):
            continue
        if any(
            path == open_path or path.startswith(f"{open_path}/")
            for open_path in feature.open_paths
        ):
            continue
        if any(path == prefix or path.startswith(f"{prefix}/") for prefix in feature.prefixes):
            return feature
    return None


_cache: dict[uuid.UUID, tuple[float, dict[str, Any]]] = {}


async def tenant_features(tenant_id: uuid.UUID) -> dict[str, Any]:
    """The organization's switches, cached briefly (the tenants table has no row policy)."""
    cached = _cache.get(tenant_id)
    if cached is not None and time.monotonic() - cached[0] < CACHE_SECONDS:
        return cached[1]
    from app.db.models import Tenant
    from app.db.session import SessionFactory

    try:
        async with SessionFactory() as session:
            value = await session.scalar(select(Tenant.features).where(Tenant.id == tenant_id))
    except SQLAlchemyError:
        # Product switches, not a security boundary: don't take the workspace down with them.
        logger.warning("organization_features_unreadable", tenant_id=str(tenant_id))
        return {}
    features = dict(value or {})
    _cache[tenant_id] = (time.monotonic(), features)
    return features


def forget(tenant_id: uuid.UUID | None = None) -> None:
    """Drop cached switches (after a change on this server, and in tests)."""
    if tenant_id is None:
        _cache.clear()
    else:
        _cache.pop(tenant_id, None)


async def feature_on(tenant_id: uuid.UUID, key: str) -> bool:
    return is_on(await tenant_features(tenant_id), key)


async def tenant_feature_on(tenant_id: uuid.UUID | str | None, key: str) -> bool:
    """Like ``feature_on`` for callers holding the tenant id as text (None: on)."""
    if tenant_id is None:
        return True
    try:
        parsed = tenant_id if isinstance(tenant_id, uuid.UUID) else uuid.UUID(str(tenant_id))
    except ValueError:
        return True
    return await feature_on(parsed, key)
