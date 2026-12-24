"""Approved training examples guide runs through Agno's knowledge references.

When an agent or team has approved examples (and the workspace uses them),
its run gets a ``knowledge_retriever``. Agno calls it with the person's
message before the model runs; it answers the few closest examples, which
Agno adds to the message as references. A knowledge base the agent already
has keeps working: both are asked and their results joined. Nothing here can
fail a run: a retrieval problem only means no examples this time.
"""

from __future__ import annotations

import inspect
import uuid
from collections.abc import Callable
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.db import session as db_session
from app.db.models import TrainingExample
from app.tenancy.context import TenantContext
from app.training import service
from app.training.service import KEYWORD_MIN, VECTOR_MIN, TrainingRepository

logger = get_logger(__name__)

Retriever = Callable[..., Any]


def example_document(ranked: service.Ranked) -> dict[str, Any]:
    row = ranked.example
    content = f"Question: {row.question}\nGood answer: {row.answer}"
    if row.guidance:
        content += f"\nWhy: {row.guidance}"
    return {
        "name": "Approved example",
        "content": content,
        "meta_data": {
            "kind": "training_example",
            "example_id": str(row.id),
            "score": round(ranked.score, 4),
            "matched_by": ranked.by,
        },
    }


async def training_retriever(
    session: AsyncSession, context: TenantContext, target_type: str, target_id: uuid.UUID
) -> Retriever | None:
    """A retriever for this agent's or team's approved examples, or None when there are none."""
    try:
        repo = TrainingRepository(session, context)
        settings = await repo.settings()
        if not settings.use_in_runs:
            return None
        approved = int(
            await session.scalar(
                select(func.count())
                .select_from(TrainingExample)
                .where(
                    TrainingExample.tenant_id == context.tenant_id,
                    TrainingExample.target_type == target_type,
                    TrainingExample.target_id == target_id,
                    TrainingExample.status == "approved",
                )
            )
            or 0
        )
        if approved == 0:
            return None
        embedder = await service.embedder_for(session, context)
    except Exception:  # noqa: BLE001 - training must never stop a run from starting
        logger.warning("training_retriever_unavailable", target_type=target_type)
        return None
    limit = settings.max_examples
    tenant_id = context.tenant_id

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
                    logger.info("training_query_embedding_failed")
            async with db_session.SessionFactory() as scoped, scoped.begin():
                await db_session.apply_tenant_guc(scoped, tenant_id)
                ranked = await TrainingRepository(scoped, context).rank(
                    text,
                    vector=vector,
                    target_type=target_type,
                    target_id=target_id,
                    approved_only=True,
                    limit=limit,
                )
                picked = [
                    item
                    for item in ranked
                    if item.score >= (VECTOR_MIN if item.by == "meaning" else KEYWORD_MIN)
                ]
                if picked:
                    await scoped.execute(
                        update(TrainingExample)
                        .where(
                            TrainingExample.tenant_id == tenant_id,
                            TrainingExample.id.in_([item.example.id for item in picked]),
                        )
                        .values(
                            use_count=TrainingExample.use_count + 1,
                            last_used_at=service.now(),
                        )
                        .execution_options(synchronize_session=False)
                    )
                return [example_document(item) for item in picked]
        except Exception:  # noqa: BLE001
            logger.warning("training_retrieval_failed", target_type=target_type)
            return []

    return retrieve


def combine_retrievers(*retrievers: Retriever | None) -> Retriever | None:
    """One retriever asking each of several (knowledge base, training examples) in turn."""
    present = [item for item in retrievers if item is not None]
    if not present:
        return None
    if len(present) == 1:
        return present[0]

    async def retrieve(query: str, num_documents: int | None = None, **kwargs: Any) -> list[Any]:
        documents: list[Any] = []
        for item in present:
            try:
                found = item(query=query, num_documents=num_documents, **kwargs)
                if inspect.isawaitable(found):
                    found = await found
                documents.extend(found or [])
            except Exception:  # noqa: BLE001 - one source failing keeps the others
                logger.warning("retriever_failed")
        return documents

    return retrieve
