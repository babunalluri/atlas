"""Recall: facts from a memory group join a run through Agno's knowledge references.

When an agent or team has **Memory retrieval** on, its run gets a
``knowledge_retriever`` (joined with any knowledge base and training examples).
Agno calls it with the person's message; it answers the closest facts the
person may see (shared facts, and their own personal ones), within the group's
retrieval limits. A problem here only means no memories this time.
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.db import session as db_session
from app.memory.service import MemoryRepository, Recalled, can_be_remembered
from app.tenancy.context import TenantContext
from app.training.runtime import Retriever

logger = get_logger(__name__)


def fact_document(item: Recalled) -> dict[str, Any]:
    row = item.fact
    when = row.valid_at.date().isoformat() if row.valid_at else ""
    return {
        "name": "Memory",
        "content": f"{row.fact} (remembered {when})" if when else row.fact,
        "meta_data": {
            "kind": "memory_fact",
            "fact_id": str(row.id),
            "scope": row.scope,
            "score": round(item.score, 4),
            "matched_by": item.by,
        },
    }


def _group_id(raw: Any) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(raw)) if raw else None
    except ValueError:
        return None


async def memory_retriever(
    session: AsyncSession,
    context: TenantContext,
    *,
    retrieval: bool,
    group_id: Any,
) -> Retriever | None:
    """A retriever over the group's facts, or None when retrieval is off or the group is gone."""
    if not retrieval:
        return None
    try:
        repo = MemoryRepository(session, context)
        group = await repo.resolve(_group_id(group_id))
        if group is None:
            return None
        settings = repo.settings_of(group)
        from app.training.service import embedder_for

        embedder = await embedder_for(session, context)
    except Exception:  # noqa: BLE001 - memory must never stop a run from starting
        logger.warning("memory_retriever_unavailable")
        return None
    tenant_id = context.tenant_id
    group_ref = group.id
    # Guests, embed visitors and service accounts only ever see shared facts.
    person = context.user_id if can_be_remembered(context) else None

    async def retrieve(
        query: str, num_documents: int | None = None, **_: Any
    ) -> list[dict[str, Any]]:
        text = query if isinstance(query, str) else str(query or "")
        if not text.strip():
            return []
        try:
            vector = None
            if embedder.available:
                try:
                    vector = (await embedder.embed([text[:8000]]))[0]
                except Exception:  # noqa: BLE001 - fall back to keywords
                    logger.info("memory_query_embedding_failed")
            async with db_session.SessionFactory() as scoped, scoped.begin():
                await db_session.apply_tenant_guc(scoped, tenant_id)
                scoped_repo = MemoryRepository(scoped, context)
                current = await scoped_repo.get(group_ref)
                if current is None:
                    return []
                found = await scoped_repo.recall(
                    current, text, user_id=person, vector=vector, settings=settings
                )
                return [fact_document(item) for item in found]
        except Exception:  # noqa: BLE001
            logger.warning("memory_retrieval_failed")
            return []

    return retrieve
