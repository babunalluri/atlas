"""Which knowledge bases an agent or team searches.

Agents keep them in their version's ``team_config`` (``knowledge_base_ids``;
older versions have a single ``knowledge_base_id``). Teams keep them in their
settings. Ids are checked against the workspace when saved, so an agent can't
point at another workspace's knowledge base (retrieval is tenant-scoped too).
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Sequence
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import KnowledgeBase
from app.tenancy.context import TenantContext

MAX_PER_TARGET = 10


def _as_uuid(value: Any) -> uuid.UUID | None:
    try:
        return value if isinstance(value, uuid.UUID) else uuid.UUID(str(value))
    except (TypeError, ValueError):
        return None


def ids_from_config(team_config: dict[str, Any] | None) -> list[uuid.UUID]:
    """An agent version's knowledge bases, oldest single-id form included."""
    config = team_config or {}
    raw: Iterable[Any] = config.get("knowledge_base_ids") or (
        [config["knowledge_base_id"]] if config.get("knowledge_base_id") else []
    )
    found = [_as_uuid(item) for item in raw]
    return list(dict.fromkeys(item for item in found if item is not None))


def store_ids(team_config: dict[str, Any], ids: Sequence[uuid.UUID]) -> None:
    """Write ids into ``team_config`` (the first also as the legacy single id)."""
    unique = list(dict.fromkeys(ids))
    team_config.pop("knowledge_base_id", None)
    team_config.pop("knowledge_base_ids", None)
    if unique:
        team_config["knowledge_base_ids"] = [str(item) for item in unique]
        team_config["knowledge_base_id"] = str(unique[0])


async def check_ids(
    session: AsyncSession, context: TenantContext, ids: Sequence[uuid.UUID]
) -> list[uuid.UUID]:
    """The ids, de-duplicated, or LookupError if any isn't this workspace's."""
    unique = list(dict.fromkeys(ids))
    if len(unique) > MAX_PER_TARGET:
        raise ValueError(f"Attach at most {MAX_PER_TARGET} knowledge bases")
    if not unique:
        return []
    found = set(
        (
            await session.scalars(
                select(KnowledgeBase.id).where(
                    KnowledgeBase.tenant_id == context.tenant_id, KnowledgeBase.id.in_(unique)
                )
            )
        ).all()
    )
    if len(found) != len(unique):
        raise LookupError("Knowledge base not found")
    return unique
