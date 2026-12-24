"""Knowledge bases (`/admin/knowledge`): document collections agents and teams search.

Admins create a base (name and description), add documents by upload, from a
web page, by crawling a whole site in the background, from the document
store or from GitHub, and attach bases to agents and teams. Documents are
found by meaning when an embedding credential exists, else by keywords.
"""

from __future__ import annotations

import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, HTTPException, Response, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.factory import AgentFactoryService
from app.api.schemas import (
    KnowledgeIngestGithubIn,
    KnowledgeIngestS3In,
    KnowledgeIngestUrlIn,
    KnowledgeSourceOut,
)
from app.auth.dependencies import require_roles
from app.core.logging import get_logger
from app.core.settings import get_settings
from app.db.models import (
    AgentConfig,
    AgentVersion,
    KnowledgeBase,
    KnowledgeChunk,
    KnowledgeCrawl,
    KnowledgeSource,
    Role,
    TeamConfig,
    TeamVersion,
)
from app.db.repositories import CredentialRepository, KnowledgeRepository
from app.db.session import tenant_session
from app.knowledge import build_tenant_knowledge_store, crawl_jobs, indexing, web
from app.knowledge.attach import ids_from_config
from app.knowledge.extract import ACCEPT
from app.storage.documents import display_name_from_uri, get_document_store, tenant_owns_uri
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

router = APIRouter(prefix="/admin/knowledge", tags=["admin-knowledge"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session)]

NAME_RULE = re.compile(r"^[A-Za-z0-9_-]{3,100}$")
MAX_FILES_PER_REQUEST = 20
MAX_CRAWL_PAGES = 500


def _is_missing_object_error(exc: BaseException) -> bool:
    """True for permanent missing-object errors from local or S3 stores."""
    if isinstance(exc, FileNotFoundError):
        return True
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        code = str(response.get("Error", {}).get("Code") or "")
        if code in {"NoSuchKey", "404", "NotFound", "NoSuchBucket"}:
            return True
    return type(exc).__name__ in {"NoSuchKey", "NotFound"}


# ---- shapes ---------------------------------------------------------------------------------


class KnowledgeBaseIn(BaseModel):
    name: str = Field(max_length=100)
    description: str = Field(default="", max_length=500)
    config: dict[str, Any] = Field(default_factory=dict)


class KnowledgeBaseUpdateIn(BaseModel):
    name: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    config: dict[str, Any] | None = None


class KnowledgeBaseOut(BaseModel):
    id: uuid.UUID
    name: str
    description: str
    config: dict[str, Any]
    created_at: datetime | None = None
    updated_at: datetime | None = None
    documents: int = 0
    ready: int = 0
    failed: int = 0
    processing: int = 0
    chunks: int = 0
    keyword_only_chunks: int = 0
    crawling: bool = False


class UsedBy(BaseModel):
    id: uuid.UUID
    name: str
    kind: str


class CrawlOut(BaseModel):
    id: uuid.UUID
    start_url: str
    status: str
    max_pages: int
    pages_fetched: int
    pages_indexed: int
    pages_unchanged: int
    pages_failed: int
    pages_skipped: int
    last_url: str | None
    error: str | None
    failures: list[dict[str, str]]
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class KnowledgeBaseDetailOut(KnowledgeBaseOut):
    used_by: list[UsedBy] = Field(default_factory=list)
    crawls: list[CrawlOut] = Field(default_factory=list)
    embeddings_available: bool = False
    accept: str = ACCEPT
    max_upload_bytes: int = 0


class CrawlIn(BaseModel):
    url: str = Field(min_length=4, max_length=2000)
    max_pages: int = Field(default=50, ge=1, le=MAX_CRAWL_PAGES)


class KnowledgeSearchIn(BaseModel):
    query: str = Field(min_length=1, max_length=4000)
    top_k: int = Field(default=6, ge=1, le=20)
    score_threshold: float | None = Field(default=None, ge=0, le=1)


class KnowledgeSearchOut(BaseModel):
    id: str
    content: str
    score: float
    source_id: str
    metadata: dict[str, Any]


class UploadResult(BaseModel):
    added: list[KnowledgeSourceOut] = Field(default_factory=list)
    duplicates: list[KnowledgeSourceOut] = Field(default_factory=list)
    failed: list[dict[str, str]] = Field(default_factory=list)


def _source_out(source: KnowledgeSource) -> KnowledgeSourceOut:
    metadata = dict(source.metadata_ or {})
    if source.error_message:
        metadata["error_message"] = source.error_message
    metadata["chunk_count"] = source.chunk_count
    metadata["embedding_model"] = source.embedding_model
    metadata["keyword_only"] = source.status == "ready" and source.embedding_model is None
    metadata.pop("crawl_id", None)
    return KnowledgeSourceOut(
        id=source.id,
        knowledge_base_id=source.knowledge_base_id,
        kind=source.kind,
        uri=display_name_from_uri(source.uri),
        status=source.status,
        metadata=metadata,
        created_at=source.created_at,
        updated_at=source.updated_at,
    )


def _crawl_out(crawl: KnowledgeCrawl) -> CrawlOut:
    return CrawlOut(
        id=crawl.id,
        start_url=crawl.start_url,
        status=crawl_jobs.effective_status(crawl),
        max_pages=crawl.max_pages,
        pages_fetched=crawl.pages_fetched,
        pages_indexed=crawl.pages_indexed,
        pages_unchanged=crawl.pages_unchanged,
        pages_failed=crawl.pages_failed,
        pages_skipped=crawl.pages_skipped,
        last_url=crawl.last_url,
        error=crawl.error,
        failures=list(crawl.failures or [])[:20],
        created_at=crawl.created_at,
        started_at=crawl.started_at,
        finished_at=crawl.finished_at,
    )


def _check_name(name: str) -> str:
    cleaned = name.strip()
    if not NAME_RULE.match(cleaned):
        raise HTTPException(
            status_code=422,
            detail="Name: 3 to 100 letters, numbers, underscores or hyphens (e.g. company_docs)",
        )
    return cleaned


def _check_description(description: str) -> str:
    cleaned = description.strip()
    if not 10 <= len(cleaned) <= 500:
        raise HTTPException(status_code=422, detail="Description: 10 to 500 characters")
    return cleaned


async def _name_taken(
    session: AsyncSession, context: TenantContext, name: str, *, other_than: uuid.UUID | None
) -> bool:
    statement = select(KnowledgeBase.id).where(
        KnowledgeBase.tenant_id == context.tenant_id,
        func.lower(KnowledgeBase.name) == name.lower(),
    )
    if other_than is not None:
        statement = statement.where(KnowledgeBase.id != other_than)
    return (await session.scalar(statement.limit(1))) is not None


async def _summaries(
    session: AsyncSession, context: TenantContext, base_ids: list[uuid.UUID] | None = None
) -> list[KnowledgeBaseOut]:
    tid = context.tenant_id
    statement = select(KnowledgeBase).where(KnowledgeBase.tenant_id == tid)
    if base_ids is not None:
        statement = statement.where(KnowledgeBase.id.in_(base_ids))
    bases = list((await session.scalars(statement.order_by(KnowledgeBase.created_at.desc()))).all())
    if not bases:
        return []
    ids = [base.id for base in bases]
    documents: dict[uuid.UUID, tuple[int, int, int, int]] = {}
    for base_id, total, ready, failed in (
        await session.execute(
            select(
                KnowledgeSource.knowledge_base_id,
                func.count(),
                func.sum(case((KnowledgeSource.status == "ready", 1), else_=0)),
                func.sum(case((KnowledgeSource.status == "failed", 1), else_=0)),
            )
            .where(KnowledgeSource.tenant_id == tid, KnowledgeSource.knowledge_base_id.in_(ids))
            .group_by(KnowledgeSource.knowledge_base_id)
        )
    ).all():
        ready, failed = int(ready or 0), int(failed or 0)
        documents[base_id] = (int(total), ready, failed, int(total) - ready - failed)
    chunks: dict[uuid.UUID, tuple[int, int]] = {}
    for base_id, total, keyword_only in (
        await session.execute(
            select(
                KnowledgeChunk.knowledge_base_id,
                func.count(),
                func.sum(case((KnowledgeChunk.embedding.is_(None), 1), else_=0)),
            )
            .where(KnowledgeChunk.tenant_id == tid, KnowledgeChunk.knowledge_base_id.in_(ids))
            .group_by(KnowledgeChunk.knowledge_base_id)
        )
    ).all():
        chunks[base_id] = (int(total), int(keyword_only or 0))
    crawling = set()
    for crawl in (
        await session.scalars(
            select(KnowledgeCrawl).where(
                KnowledgeCrawl.tenant_id == tid,
                KnowledgeCrawl.knowledge_base_id.in_(ids),
                KnowledgeCrawl.status.in_(crawl_jobs.ACTIVE),
            )
        )
    ).all():
        if crawl_jobs.effective_status(crawl) in crawl_jobs.ACTIVE:
            crawling.add(crawl.knowledge_base_id)
    out = []
    for base in bases:
        total, ready, failed, processing = documents.get(base.id, (0, 0, 0, 0))
        chunk_total, keyword_only = chunks.get(base.id, (0, 0))
        out.append(
            KnowledgeBaseOut(
                id=base.id,
                name=base.name,
                description=base.description or "",
                config=base.config or {},
                created_at=base.created_at,
                updated_at=base.updated_at,
                documents=total,
                ready=ready,
                failed=failed,
                processing=processing,
                chunks=chunk_total,
                keyword_only_chunks=keyword_only,
                crawling=base.id in crawling,
            )
        )
    return out


async def _used_by(
    session: AsyncSession, context: TenantContext, base_id: uuid.UUID
) -> list[UsedBy]:
    """Agents and teams whose live or draft version searches this base."""
    tid = context.tenant_id
    found: dict[uuid.UUID, UsedBy] = {}
    agent_rows = (
        await session.execute(
            select(AgentConfig.id, AgentConfig.name, AgentVersion.team_config)
            .join(AgentVersion, AgentVersion.agent_config_id == AgentConfig.id)
            .where(
                AgentConfig.tenant_id == tid,
                AgentVersion.tenant_id == tid,
                (AgentVersion.id == AgentConfig.published_version_id)
                | (AgentVersion.status == "draft"),
            )
        )
    ).all()
    for config_id, name, team_config in agent_rows:
        if base_id in ids_from_config(team_config):
            found[config_id] = UsedBy(id=config_id, name=name, kind="agent")
    team_rows = (
        await session.execute(
            select(TeamConfig.id, TeamConfig.name, TeamVersion.settings)
            .join(TeamVersion, TeamVersion.team_config_id == TeamConfig.id)
            .where(
                TeamConfig.tenant_id == tid,
                TeamVersion.tenant_id == tid,
                (TeamVersion.id == TeamConfig.published_version_id)
                | (TeamVersion.status == "draft"),
            )
        )
    ).all()
    for config_id, name, settings in team_rows:
        raw = (settings or {}).get("knowledge_base_ids") or []
        if str(base_id) in {str(item) for item in raw}:
            found[config_id] = UsedBy(id=config_id, name=name, kind="team")
    return sorted(found.values(), key=lambda item: (item.kind, item.name.lower()))


async def _base_or_404(
    session: AsyncSession, context: TenantContext, base_id: uuid.UUID
) -> KnowledgeBase:
    base = await KnowledgeRepository(session, context).get_base(base_id)
    if base is None:
        raise HTTPException(status_code=404, detail="Knowledge base not found")
    return base


# ---- bases ----------------------------------------------------------------------------------


@router.get("/bases", response_model=list[KnowledgeBaseOut])
async def list_bases(context: AdminContext, session: TenantSession) -> list[KnowledgeBaseOut]:
    return await _summaries(session, context)


@router.get("/sources", response_model=list[KnowledgeSourceOut])
async def list_all_sources(
    context: AdminContext, session: TenantSession
) -> list[KnowledgeSourceOut]:
    sources = await KnowledgeRepository(session, context).list_all_sources()
    return [_source_out(source) for source in sources]


@router.post("/bases", response_model=KnowledgeBaseOut, status_code=201)
async def create_base(
    body: KnowledgeBaseIn, context: AdminContext, session: TenantSession
) -> KnowledgeBaseOut:
    name = _check_name(body.name)
    description = _check_description(body.description)
    if await _name_taken(session, context, name, other_than=None):
        raise HTTPException(status_code=409, detail="A knowledge base with that name exists")
    repo = KnowledgeRepository(session, context)
    base = await repo.create_base(name=name, config=body.config)
    base.description = description
    base.created_by = context.user_id
    await repo.audit(
        action="knowledge.create", resource_type="knowledge_base", resource_id=str(base.id)
    )
    await session.flush()
    await session.refresh(base)
    return (await _summaries(session, context, [base.id]))[0]


@router.get("/bases/{knowledge_base_id}", response_model=KnowledgeBaseDetailOut)
async def get_base(
    knowledge_base_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> KnowledgeBaseDetailOut:
    await _base_or_404(session, context, knowledge_base_id)
    [summary] = await _summaries(session, context, [knowledge_base_id])
    embedder = await indexing.embedder_for(session, context)
    return KnowledgeBaseDetailOut(
        **summary.model_dump(),
        used_by=await _used_by(session, context, knowledge_base_id),
        crawls=[
            _crawl_out(crawl)
            for crawl in await crawl_jobs.latest_crawls(session, context, knowledge_base_id)
        ],
        embeddings_available=embedder.available,
        max_upload_bytes=get_settings().max_upload_bytes,
    )


@router.patch("/bases/{knowledge_base_id}", response_model=KnowledgeBaseOut)
async def update_base(
    knowledge_base_id: uuid.UUID,
    body: KnowledgeBaseUpdateIn,
    context: AdminContext,
    session: TenantSession,
) -> KnowledgeBaseOut:
    base = await _base_or_404(session, context, knowledge_base_id)
    changed: dict[str, Any] = {}
    if body.name is not None and body.name.strip() != base.name:
        name = _check_name(body.name)
        if await _name_taken(session, context, name, other_than=base.id):
            raise HTTPException(status_code=409, detail="A knowledge base with that name exists")
        base.name = changed["name"] = name
    if body.description is not None and body.description.strip() != base.description:
        base.description = changed["description"] = _check_description(body.description)
    if body.config is not None:
        base.config = body.config
        changed["config"] = True
    if changed:
        await KnowledgeRepository(session, context).audit(
            action="knowledge.update",
            resource_type="knowledge_base",
            resource_id=str(base.id),
            details={"fields": sorted(changed)},
        )
    await session.flush()
    await session.refresh(base)
    return (await _summaries(session, context, [base.id]))[0]


@router.delete("/bases/{knowledge_base_id}", status_code=204)
async def delete_base(
    knowledge_base_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = KnowledgeRepository(session, context)
    # A running crawl notices its row is gone and stops.
    uris = await repo.delete_base(knowledge_base_id)
    if uris is None:
        raise HTTPException(status_code=404, detail="Knowledge base not found")
    store = get_document_store()
    for uri in uris:
        await store.delete(uri)
    return Response(status_code=204)


# ---- documents ------------------------------------------------------------------------------


@router.get("/bases/{knowledge_base_id}/sources", response_model=list[KnowledgeSourceOut])
async def list_sources(
    knowledge_base_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[KnowledgeSourceOut]:
    await _base_or_404(session, context, knowledge_base_id)
    sources = await KnowledgeRepository(session, context).list_sources(knowledge_base_id)
    return [_source_out(source) for source in sources]


async def _add(
    session: AsyncSession,
    context: TenantContext,
    knowledge_base_id: uuid.UUID,
    **kwargs: Any,
) -> indexing.Added:
    try:
        added = await indexing.add_document(
            session, context, knowledge_base_id=knowledge_base_id, **kwargs
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="Knowledge base not found") from exc
    except indexing.IndexingError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if added.created:
        await KnowledgeRepository(session, context).audit(
            action="knowledge.document.add",
            resource_type="knowledge_base",
            resource_id=str(knowledge_base_id),
            details={"kind": added.source.kind, "source_id": str(added.source.id)},
        )
    return added


@router.post(
    "/bases/{knowledge_base_id}/upload", response_model=KnowledgeSourceOut, status_code=201
)
async def upload_source(
    knowledge_base_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    file: Annotated[UploadFile, File()],
) -> KnowledgeSourceOut:
    data = await file.read(get_settings().max_upload_bytes + 1)
    added = await _add(
        session,
        context,
        knowledge_base_id,
        kind="upload",
        data=data,
        filename=file.filename or "upload.txt",
        content_type=file.content_type,
    )
    return _source_out(added.source)


@router.post("/bases/{knowledge_base_id}/documents", response_model=UploadResult, status_code=201)
async def upload_documents(
    knowledge_base_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    files: Annotated[list[UploadFile], File()],
) -> UploadResult:
    """Several files at once; each succeeds or fails on its own."""
    await _base_or_404(session, context, knowledge_base_id)
    if len(files) > MAX_FILES_PER_REQUEST:
        raise HTTPException(
            status_code=422, detail=f"Upload at most {MAX_FILES_PER_REQUEST} files at a time"
        )
    result = UploadResult()
    embedder = await indexing.embedder_for(session, context)
    limit = get_settings().max_upload_bytes
    for upload in files:
        name = Path(upload.filename or "upload").name[:200]
        data = await upload.read(limit + 1)
        try:
            async with session.begin_nested():
                added = await indexing.add_document(
                    session,
                    context,
                    knowledge_base_id=knowledge_base_id,
                    kind="upload",
                    data=data,
                    filename=name,
                    content_type=upload.content_type,
                    embedder=embedder,
                )
        except indexing.IndexingError as exc:
            result.failed.append({"filename": name, "error": str(exc)})
            continue
        if added.created:
            result.added.append(_source_out(added.source))
        else:
            result.duplicates.append(_source_out(added.source))
    if result.added:
        await KnowledgeRepository(session, context).audit(
            action="knowledge.document.add",
            resource_type="knowledge_base",
            resource_id=str(knowledge_base_id),
            details={"kind": "upload", "count": len(result.added)},
        )
    return result


@router.post(
    "/bases/{knowledge_base_id}/ingest/url", response_model=KnowledgeSourceOut, status_code=201
)
async def ingest_url(
    knowledge_base_id: uuid.UUID,
    body: KnowledgeIngestUrlIn,
    context: AdminContext,
    session: TenantSession,
) -> KnowledgeSourceOut:
    """One web page (or linked document), fetched through the SSRF-safe fetcher."""
    await _base_or_404(session, context, knowledge_base_id)
    try:
        page = await crawl_jobs.fetcher_factory().get(body.url.strip())
        text, title, content_type = web.page_text(page)
    except (web.UnsafeUrl, web.FetchFailed) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except ValueError as exc:  # ExtractionError
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    name = (Path(page.url.rstrip("/")).name or "page")[:150]
    added = await _add(
        session,
        context,
        knowledge_base_id,
        kind="url",
        data=text.encode(),
        filename=f"{name}.txt",
        content_type="text/plain",
        metadata={"source_url": page.url, "title": title, "page_type": content_type},
    )
    return _source_out(added.source)


@router.post(
    "/bases/{knowledge_base_id}/ingest/s3", response_model=KnowledgeSourceOut, status_code=201
)
async def ingest_s3(
    knowledge_base_id: uuid.UUID,
    body: KnowledgeIngestS3In,
    context: AdminContext,
    session: TenantSession,
) -> KnowledgeSourceOut:
    uri = body.uri.strip()
    store = get_document_store()
    # Only this workspace's own files: the store holds every tenant's documents.
    if not tenant_owns_uri(store, uri, str(context.tenant_id)):
        raise HTTPException(status_code=404, detail="Document URI not found in store")
    try:
        data = await store.get(uri)
    except Exception as exc:
        if _is_missing_object_error(exc):
            raise HTTPException(status_code=404, detail="Document URI not found in store") from exc
        raise HTTPException(
            status_code=503, detail="Document store temporarily unavailable"
        ) from exc
    added = await _add(
        session,
        context,
        knowledge_base_id,
        kind="s3",
        data=data,
        filename=display_name_from_uri(uri),
        metadata={"source_uri": uri},
        store_uri=uri,
    )
    return _source_out(added.source)


@router.post(
    "/bases/{knowledge_base_id}/ingest/github",
    response_model=KnowledgeSourceOut,
    status_code=201,
)
async def ingest_github(
    knowledge_base_id: uuid.UUID,
    body: KnowledgeIngestGithubIn,
    context: AdminContext,
    session: TenantSession,
) -> KnowledgeSourceOut:
    from anyio import to_thread

    await _base_or_404(session, context, knowledge_base_id)
    repo_name = body.repo.strip().strip("/")
    if repo_name.count("/") != 1:
        raise HTTPException(status_code=400, detail="repo must be owner/name")
    credentials = CredentialRepository(session, context)
    credential = (
        await credentials.get(body.credential_id)
        if body.credential_id is not None
        else await credentials.get_for_provider("github")
    )
    if body.credential_id is not None and credential is None:
        raise HTTPException(status_code=404, detail="Credential not found")
    token = (
        AgentFactoryService._decrypt(  # noqa: SLF001
            credential.encrypted_value, credential.key_version
        )
        if credential is not None
        else None
    )

    def _fetch() -> tuple[bytes, str]:
        from github import Github

        client = Github(login_or_token=token) if token else Github()
        content = client.get_repo(repo_name).get_contents(body.path, ref=body.ref)
        if isinstance(content, list):
            raise ValueError("path must point to a file, not a directory")
        raw = content.decoded_content
        if raw is None:
            raise ValueError("GitHub file has no decodable content")
        return raw, content.name or Path(body.path).name

    try:
        data, filename = await to_thread.run_sync(_fetch)
    except Exception as exc:
        logger.info("knowledge_github_fetch_failed", repo=repo_name)
        raise HTTPException(
            status_code=400, detail="GitHub fetch failed: check the repository, path and access"
        ) from exc
    if Path(filename).suffix.lower() not in {".pdf", ".docx", ".md", ".json", ".csv", ".html"}:
        filename = f"{filename}.txt"  # source code and config files are plain text
    added = await _add(
        session,
        context,
        knowledge_base_id,
        kind="github",
        data=data,
        filename=filename,
        metadata={
            "repo": repo_name,
            "path": body.path,
            "ref": body.ref,
            "credential_id": str(body.credential_id) if body.credential_id else None,
        },
    )
    return _source_out(added.source)


@router.post("/sources/{source_id}/reindex", response_model=KnowledgeSourceOut)
async def reindex_source(
    source_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> KnowledgeSourceOut:
    source = await KnowledgeRepository(session, context).get_source(source_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Knowledge source not found")
    try:
        await indexing.reindex(session, context, source)
    except Exception as exc:
        # A missing file is permanent; anything else (S3, network) may pass.
        if _is_missing_object_error(exc):
            source.status = "failed"
            source.error_message = "The stored file is no longer available"
            return _source_out(source)
        raise HTTPException(
            status_code=503, detail="Document store temporarily unavailable; retry shortly"
        ) from exc
    return _source_out(source)


@router.delete("/sources/{source_id}", status_code=204)
async def delete_source(
    source_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = KnowledgeRepository(session, context)
    source = await repo.get_source(source_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Knowledge source not found")
    uri = source.uri
    await repo.delete_source(source_id)
    if source.kind != "s3":  # an ingested store URI belongs to whoever put it there
        await get_document_store().delete(uri)
    return Response(status_code=204)


@router.post("/bases/{knowledge_base_id}/embed")
async def embed_base(
    knowledge_base_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> dict[str, int]:
    """Add embeddings to documents indexed without one (keyword-only)."""
    await _base_or_404(session, context, knowledge_base_id)
    embedder = await indexing.embedder_for(session, context)
    if not embedder.available:
        raise HTTPException(
            status_code=409,
            detail="Embeddings need an OpenAI credential: add one in Credentials. "
            "Until then documents are found by keywords.",
        )
    try:
        made, pending = await indexing.embed_pending(
            session, context, knowledge_base_id, embedder=embedder
        )
    except Exception as exc:
        logger.warning("knowledge_embed_failed", exc_info=True)
        raise HTTPException(status_code=502, detail="Embeddings could not be made") from exc
    return {"embedded": made, "pending": pending}


# ---- crawls ---------------------------------------------------------------------------------


@router.post("/bases/{knowledge_base_id}/crawl", response_model=CrawlOut, status_code=202)
async def start_crawl(
    knowledge_base_id: uuid.UUID, body: CrawlIn, context: AdminContext, session: TenantSession
) -> CrawlOut:
    await _base_or_404(session, context, knowledge_base_id)
    try:
        crawl = await crawl_jobs.start_crawl(
            session,
            context,
            knowledge_base_id=knowledge_base_id,
            url=body.url,
            max_pages=body.max_pages,
        )
    except crawl_jobs.CrawlRefused as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    await session.refresh(crawl)
    return _crawl_out(crawl)


@router.get("/bases/{knowledge_base_id}/crawls", response_model=list[CrawlOut])
async def list_crawls(
    knowledge_base_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[CrawlOut]:
    await _base_or_404(session, context, knowledge_base_id)
    crawls = await crawl_jobs.latest_crawls(session, context, knowledge_base_id, limit=20)
    return [_crawl_out(crawl) for crawl in crawls]


@router.post("/crawls/{crawl_id}/stop", response_model=CrawlOut)
async def stop_crawl(
    crawl_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> CrawlOut:
    crawl = await session.scalar(
        select(KnowledgeCrawl).where(
            KnowledgeCrawl.tenant_id == context.tenant_id, KnowledgeCrawl.id == crawl_id
        )
    )
    if crawl is None:
        raise HTTPException(status_code=404, detail="Crawl not found")
    if crawl_jobs.effective_status(crawl) == "interrupted":
        crawl.status = "interrupted"
        crawl.finished_at = crawl_jobs.now()
    else:
        await crawl_jobs.request_stop(session, crawl, context.user_id)
    await session.flush()
    await session.refresh(crawl)
    return _crawl_out(crawl)


# ---- search ---------------------------------------------------------------------------------


@router.post("/bases/{knowledge_base_id}/search", response_model=list[KnowledgeSearchOut])
async def test_search(
    knowledge_base_id: uuid.UUID,
    body: KnowledgeSearchIn,
    context: AdminContext,
    session: TenantSession,
) -> list[KnowledgeSearchOut]:
    await _base_or_404(session, context, knowledge_base_id)
    embedder = await indexing.embedder_for(session, context)
    vector = None
    if embedder.available:
        try:
            vector = (await embedder.embed([body.query]))[0]
        except Exception:  # noqa: BLE001 - keywords still work
            logger.info("knowledge_search_embedding_failed")
    settings = get_settings()
    results = await build_tenant_knowledge_store(session, context, settings=settings).search(
        knowledge_base_id,
        body.query,
        vector,
        top_k=body.top_k,
        score_threshold=body.score_threshold
        if body.score_threshold is not None
        else settings.knowledge_score_threshold,
        max_context_chars=settings.max_knowledge_context_chars,
    )
    return [
        KnowledgeSearchOut(
            id=item["id"],
            content=item["content"],
            score=float(
                item["meta_data"].get("rerank_score")
                or (
                    item["meta_data"]["semantic_score"]
                    if vector is not None
                    else item["meta_data"]["keyword_score"]
                )
            ),
            source_id=str(item["meta_data"]["source_id"]),
            metadata={**item["meta_data"], "matched_by": "meaning" if vector else "keywords"},
        )
        for item in results
    ]
