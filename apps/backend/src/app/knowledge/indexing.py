"""Adding documents to a knowledge base: store the original, extract text, chunk, embed.

Embeddings use the workspace's OpenAI credential (or the platform key). With
neither, chunks are still stored and found by keywords (Postgres full-text
search), and ``embed_pending`` adds embeddings once a credential exists.
"""

from __future__ import annotations

import hashlib
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.core.settings import get_settings
from app.db.models import KnowledgeChunk, KnowledgeSource
from app.db.repositories import CredentialRepository, KnowledgeRepository
from app.knowledge.chunking import chunk_text
from app.knowledge.embeddings import EmbeddingService
from app.knowledge.extract import ExtractionError, extract
from app.storage.documents import get_document_store
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

EMBED_BATCH = 100


class IndexingError(ValueError):
    """The document can't be added; the message is safe to show."""


async def embedder_for(session: AsyncSession, context: TenantContext) -> EmbeddingService:
    """The workspace's OpenAI credential, else the platform key (may be unavailable)."""
    from app.agent_runtime.factory import AgentFactoryService

    settings = get_settings()
    api_key = settings.openai_api_key.get_secret_value() or None
    credential = await CredentialRepository(session, context).get_for_provider("openai")
    if credential is not None:
        api_key = AgentFactoryService._decrypt(  # noqa: SLF001
            credential.encrypted_value, credential.key_version
        )
    return EmbeddingService(
        api_key=api_key, model=settings.embedding_model, dimensions=settings.embedding_dimensions
    )


def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


async def index_text(
    session: AsyncSession,
    context: TenantContext,
    source: KnowledgeSource,
    text: str,
    *,
    embedder: EmbeddingService | None = None,
) -> None:
    """Replace ``source``'s chunks with ``text``'s. Failures mark the source failed."""
    settings = get_settings()
    await session.execute(
        delete(KnowledgeChunk).where(
            KnowledgeChunk.tenant_id == context.tenant_id, KnowledgeChunk.source_id == source.id
        )
    )
    source.status = "indexing"
    source.error_message = None
    try:
        chunks = list(
            dict.fromkeys(
                chunk_text(
                    text,
                    size=settings.knowledge_chunk_size,
                    overlap=settings.knowledge_chunk_overlap,
                )
            )
        )
        if not chunks:
            raise IndexingError("The document has no text to index")
        if len(chunks) > settings.max_knowledge_chunks:
            raise IndexingError(
                f"The document is too long: more than {settings.max_knowledge_chunks:,} chunks"
            )
        embedder = embedder or await embedder_for(session, context)
        vectors: list[list[float] | None] = [None] * len(chunks)
        if embedder.available:
            made: list[list[float]] = []
            for start in range(0, len(chunks), EMBED_BATCH):
                made.extend(await embedder.embed(chunks[start : start + EMBED_BATCH]))
            vectors = list(made)
        name = str((source.metadata_ or {}).get("filename") or "document")
        for index, (content, vector) in enumerate(zip(chunks, vectors, strict=True)):
            session.add(
                KnowledgeChunk(
                    id=new_id(),
                    tenant_id=context.tenant_id,
                    knowledge_base_id=source.knowledge_base_id,
                    source_id=source.id,
                    content=content,
                    embedding=vector,
                    content_hash=text_hash(content),
                    token_count=max(1, len(content) // 4),
                    metadata_={
                        "chunk_index": index,
                        "filename": name,
                        **(
                            {"source_url": source.metadata_["source_url"]}
                            if (source.metadata_ or {}).get("source_url")
                            else {}
                        ),
                    },
                )
            )
        source.embedding_model = embedder.model if embedder.available else None
        source.chunk_count = len(chunks)
        source.status = "ready"
        await session.flush()
    except IndexingError as exc:
        _failed(source, str(exc))
        await session.flush()
    except Exception:
        logger.warning("knowledge_index_failed", source_id=str(source.id), exc_info=True)
        _failed(source, "Embedding failed: check the OpenAI credential, then reindex")
        await session.flush()
    # updated_at is set by the database on flush; load it now, not lazily later.
    await session.refresh(source)


def _failed(source: KnowledgeSource, message: str) -> None:
    source.status = "failed"
    source.chunk_count = 0
    source.error_message = message[:1000]


@dataclass(slots=True)
class Added:
    source: KnowledgeSource
    created: bool


async def add_document(
    session: AsyncSession,
    context: TenantContext,
    *,
    knowledge_base_id: uuid.UUID,
    kind: str,
    data: bytes,
    filename: str,
    content_type: str | None = None,
    metadata: dict[str, Any] | None = None,
    store_uri: str | None = None,
    embedder: EmbeddingService | None = None,
) -> Added:
    """Store and index one file. The same bytes twice give back the first source."""
    settings = get_settings()
    if len(data) > settings.max_upload_bytes:
        raise IndexingError(
            f"The file is larger than {settings.max_upload_bytes // (1024 * 1024)} MB"
        )
    repo = KnowledgeRepository(session, context)
    if await repo.get_base(knowledge_base_id) is None:
        raise LookupError("Knowledge base not found")
    digest = hashlib.sha256(data).hexdigest()
    existing = await repo.get_source_by_hash(knowledge_base_id, digest)
    if existing is not None:
        return Added(existing, created=False)
    safe_name = Path(filename).name.replace("\x00", "_")[:200] or "document.txt"
    try:
        extracted = extract(data, safe_name, content_type)
    except ExtractionError as exc:
        raise IndexingError(str(exc)) from exc
    uri = store_uri or await get_document_store().put(
        tenant_id=str(context.tenant_id), name=safe_name, data=data
    )
    source = await repo.create_source(
        knowledge_base_id=knowledge_base_id,
        kind=kind,
        uri=uri,
        metadata={
            "filename": safe_name,
            "content_type": extracted.content_type,
            "bytes": len(data),
            **({"title": extracted.title} if extracted.title else {}),
            **(metadata or {}),
        },
    )
    source.content_hash = digest
    await index_text(session, context, source, extracted.text, embedder=embedder)
    return Added(source, created=True)


async def reindex(
    session: AsyncSession, context: TenantContext, source: KnowledgeSource
) -> None:
    """Read the stored original again and rebuild its chunks."""
    data = await get_document_store().get(source.uri)
    metadata = source.metadata_ or {}
    try:
        extracted = extract(
            data, str(metadata.get("filename") or "document.txt"), metadata.get("content_type")
        )
    except ExtractionError as exc:
        _failed(source, str(exc))
        await session.flush()
        await session.refresh(source)
        return
    await index_text(session, context, source, extracted.text)


async def embed_pending(
    session: AsyncSession,
    context: TenantContext,
    knowledge_base_id: uuid.UUID,
    *,
    embedder: EmbeddingService,
    limit: int = 1000,
) -> tuple[int, int]:
    """Embed chunks stored without one (keyword-only). Answers (made, still waiting)."""
    pending = (
        await session.scalars(
            select(KnowledgeChunk)
            .where(
                KnowledgeChunk.tenant_id == context.tenant_id,
                KnowledgeChunk.knowledge_base_id == knowledge_base_id,
                KnowledgeChunk.embedding.is_(None),
            )
            .order_by(KnowledgeChunk.created_at)
            .limit(limit)
        )
    ).all()
    for start in range(0, len(pending), EMBED_BATCH):
        batch = pending[start : start + EMBED_BATCH]
        vectors = await embedder.embed([row.content for row in batch])
        for row, vector in zip(batch, vectors, strict=True):
            row.embedding = vector
    if pending:
        sources = {row.source_id for row in pending}
        for source in (
            await session.scalars(
                select(KnowledgeSource).where(
                    KnowledgeSource.tenant_id == context.tenant_id,
                    KnowledgeSource.id.in_(sources),
                )
            )
        ).all():
            source.embedding_model = embedder.model
    await session.flush()
    waiting = int(
        await session.scalar(
            select(func.count())
            .select_from(KnowledgeChunk)
            .where(
                KnowledgeChunk.tenant_id == context.tenant_id,
                KnowledgeChunk.knowledge_base_id == knowledge_base_id,
                KnowledgeChunk.embedding.is_(None),
            )
        )
        or 0
    )
    return len(pending), waiting
