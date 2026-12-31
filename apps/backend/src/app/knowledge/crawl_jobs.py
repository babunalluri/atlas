"""Website crawls for knowledge bases, run in the background after the request commits.

A crawl adds each page of a site as its own document. Crawling the same site
again updates pages whose text changed and leaves the rest. Progress is saved
after every page, so the admin page can show it, and a stop request is seen
between pages. A crawl whose worker vanished (the API restarted) is reported
as interrupted once its heartbeat is old.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.after_commit import run_after_commit
from app.core.logging import get_logger
from app.db import session as db_session
from app.db.models import AuditEvent, KnowledgeCrawl, KnowledgeSource
from app.knowledge import indexing, web
from app.knowledge.indexing import index_text, text_hash
from app.storage.documents import get_document_store
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

ACTIVE = ("queued", "running", "stopping")
MAX_ACTIVE_PER_TENANT = 2
STALE_AFTER = timedelta(minutes=5)
MAX_FAILURES_KEPT = 50
# Tests set a fetcher here (MockTransport); production uses a real SafeFetcher.
fetcher_factory = web.SafeFetcher
crawl_delay = 0.3


class CrawlRefused(ValueError):
    """The crawl can't start; the message is safe to show."""


def now() -> datetime:
    return datetime.now(UTC)


def effective_status(crawl: KnowledgeCrawl) -> str:
    """The stored status, or 'interrupted' for an active crawl that stopped reporting."""
    if crawl.status in ACTIVE:
        beat = crawl.heartbeat_at or crawl.started_at or crawl.created_at
        if beat is not None:
            if beat.tzinfo is None:
                beat = beat.replace(tzinfo=UTC)
            if now() - beat > STALE_AFTER:
                return "interrupted"
    return crawl.status


async def start_crawl(
    session: AsyncSession,
    context: TenantContext,
    *,
    knowledge_base_id: uuid.UUID,
    url: str,
    max_pages: int,
) -> KnowledgeCrawl:
    """Record a crawl and start it once the request's transaction commits."""
    # Check the address as given: normalizing first would drop a user name and
    # password unseen, and a bad port would fail there before it was checked.
    try:
        web.check_url(url)
    except web.UnsafeUrl as exc:
        raise CrawlRefused(str(exc)) from exc
    start = web.normalize(url)
    active = list(
        (
            await session.scalars(
                select(KnowledgeCrawl).where(
                    KnowledgeCrawl.tenant_id == context.tenant_id,
                    KnowledgeCrawl.status.in_(ACTIVE),
                )
            )
        ).all()
    )
    for crawl in active:
        if effective_status(crawl) == "interrupted":
            crawl.status = "interrupted"
            crawl.finished_at = now()
    live = [crawl for crawl in active if crawl.status in ACTIVE]
    if any(crawl.knowledge_base_id == knowledge_base_id for crawl in live):
        raise CrawlRefused("This knowledge base is already crawling a site; stop it first")
    if len(live) >= MAX_ACTIVE_PER_TENANT:
        raise CrawlRefused(
            f"At most {MAX_ACTIVE_PER_TENANT} crawls run at a time; wait for one to finish"
        )
    crawl = KnowledgeCrawl(
        id=new_id(),
        tenant_id=context.tenant_id,
        knowledge_base_id=knowledge_base_id,
        start_url=start,
        status="queued",
        max_pages=max_pages,
        failures=[],
        created_by=context.user_id,
        heartbeat_at=now(),
    )
    session.add(crawl)
    session.add(
        AuditEvent(
            id=new_id(),
            tenant_id=context.tenant_id,
            actor_id=context.user_id,
            action="knowledge.crawl.start",
            resource_type="knowledge_base",
            resource_id=str(knowledge_base_id),
            details={"url": start, "max_pages": max_pages},
        )
    )
    await session.flush()
    crawl_id = crawl.id
    run_after_commit(session, lambda: run_crawl(crawl_id, context), name="knowledge_crawl")
    return crawl


async def request_stop(session: AsyncSession, crawl: KnowledgeCrawl, actor: str) -> None:
    if crawl.status in ("queued", "running"):
        crawl.status = "stopping"
        session.add(
            AuditEvent(
                id=new_id(),
                tenant_id=crawl.tenant_id,
                actor_id=actor,
                action="knowledge.crawl.stop",
                resource_type="knowledge_base",
                resource_id=str(crawl.knowledge_base_id),
                details={"crawl_id": str(crawl.id)},
            )
        )
        await session.flush()


async def _update(crawl_id: uuid.UUID, tenant_id: uuid.UUID, **values: Any) -> str | None:
    """Save progress; answers the crawl's current status (None if it was deleted)."""
    async with db_session.SessionFactory() as scoped, scoped.begin():
        await db_session.apply_tenant_guc(scoped, tenant_id)
        crawl = await scoped.get(KnowledgeCrawl, crawl_id)
        if crawl is None or crawl.tenant_id != tenant_id:
            return None
        for key, value in values.items():
            if key == "failure":
                failures = list(crawl.failures or [])
                if len(failures) < MAX_FAILURES_KEPT:
                    failures.append(value)
                crawl.failures = failures
            elif key.startswith("add_"):
                field = key[4:]
                setattr(crawl, field, (getattr(crawl, field) or 0) + value)
            else:
                setattr(crawl, key, value)
        crawl.heartbeat_at = now()
        return crawl.status


def _page_name(url: str, content_type: str) -> str:
    parts = urlsplit(url)
    stem = PurePosixPath(parts.path).name or "index"
    suffix = {
        "text/html": ".html",
        "text/plain": ".txt",
        "text/markdown": ".md",
    }.get(content_type)
    if suffix and not stem.endswith(suffix):
        stem = f"{PurePosixPath(stem).stem or 'index'}{suffix}"
    return f"{parts.hostname}-{stem}"[:200]


async def run_crawl(crawl_id: uuid.UUID, context: TenantContext) -> None:
    tenant_id = context.tenant_id
    async with db_session.SessionFactory() as scoped, scoped.begin():
        await db_session.apply_tenant_guc(scoped, tenant_id)
        crawl = await scoped.get(KnowledgeCrawl, crawl_id)
        if crawl is None or crawl.status != "queued":
            return
        crawl.status = "running"
        crawl.started_at = crawl.heartbeat_at = now()
        start_url, max_pages, base_id = crawl.start_url, crawl.max_pages, crawl.knowledge_base_id
        # Pages this base already has from the web, by address, to update in place.
        known: dict[str, tuple[uuid.UUID, str | None]] = {}
        for source in (
            await scoped.scalars(
                select(KnowledgeSource).where(
                    KnowledgeSource.tenant_id == tenant_id,
                    KnowledgeSource.knowledge_base_id == base_id,
                    KnowledgeSource.kind == "web",
                )
            )
        ).all():
            address = (source.metadata_ or {}).get("source_url")
            if address:
                known[str(address)] = (source.id, source.content_hash)
        embedder = await indexing.embedder_for(scoped, context)
    store = get_document_store()

    async def on_page(url: str, text: str, title: str | None, content_type: str) -> None:
        outcome, failure = await _save_page(url, text, title, content_type)
        await _update(
            crawl_id,
            tenant_id,
            add_pages_fetched=1,
            last_url=url,
            **{f"add_pages_{outcome}": 1},
            **({"failure": {"url": url, "error": failure}} if failure else {}),
        )

    async def _save_page(
        url: str, text: str, title: str | None, content_type: str
    ) -> tuple[str, str | None]:
        """'indexed', 'unchanged' or 'failed' (with the reason)."""
        digest = text_hash(text)
        previous = known.get(url)
        if previous is not None and previous[1] == digest:
            return "unchanged", None
        async with db_session.SessionFactory() as scoped, scoped.begin():
            await db_session.apply_tenant_guc(scoped, tenant_id)
            duplicate = await scoped.scalar(
                select(KnowledgeSource.id).where(
                    KnowledgeSource.tenant_id == tenant_id,
                    KnowledgeSource.knowledge_base_id == base_id,
                    KnowledgeSource.content_hash == digest,
                )
            )
            if duplicate is not None:
                return "unchanged", None  # another address with the same text (/ and /index)
            name = f"{_page_name(url, content_type)}.txt"
            body = text.encode()
            uri = await store.put(tenant_id=str(tenant_id), name=name, data=body)
            metadata = {
                "filename": name,
                "content_type": "text/plain",
                "bytes": len(body),
                "source_url": url,
                "title": title,
                "page_type": content_type,
                "crawl_id": str(crawl_id),
            }
            source = await scoped.get(KnowledgeSource, previous[0]) if previous else None
            if source is not None:
                old_uri = source.uri
                source.uri = uri
                source.metadata_ = metadata
                await store.delete(old_uri)
            else:
                source = KnowledgeSource(
                    id=new_id(),
                    tenant_id=tenant_id,
                    knowledge_base_id=base_id,
                    kind="web",
                    uri=uri,
                    status="pending",
                    metadata_=metadata,
                )
                scoped.add(source)
            source.content_hash = digest
            await scoped.flush()
            await index_text(scoped, context, source, text, embedder=embedder)
            known[url] = (source.id, digest)
            if source.status != "ready":
                return "failed", source.error_message or "Indexing failed"
            return "indexed", None

    async def on_error(url: str, message: str) -> None:
        await _update(
            crawl_id,
            tenant_id,
            add_pages_fetched=1,
            add_pages_failed=1,
            last_url=url,
            failure={"url": url, "error": message[:300]},
        )

    async def should_stop() -> bool:
        status = await _update(crawl_id, tenant_id)
        return status in (None, "stopping")

    try:
        result = await web.crawl(
            start_url,
            fetcher=fetcher_factory(),
            max_pages=max_pages,
            on_page=on_page,
            on_error=on_error,
            should_stop=should_stop,
            delay=crawl_delay,
        )
    except Exception as exc:
        logger.warning("knowledge_crawl_failed", crawl_id=str(crawl_id), exc_info=True)
        message = str(exc) if isinstance(exc, (web.UnsafeUrl, web.FetchFailed)) else None
        await _update(
            crawl_id,
            tenant_id,
            status="failed",
            error=(message or "The crawl stopped because of an error")[:1000],
            finished_at=now(),
        )
        return
    async with db_session.SessionFactory() as scoped, scoped.begin():
        await db_session.apply_tenant_guc(scoped, tenant_id)
        crawl = await scoped.get(KnowledgeCrawl, crawl_id)
        if crawl is None:
            return
        crawl.pages_skipped = result.skipped_robots
        if result.stopped or crawl.status == "stopping":
            crawl.status = "stopped"
        elif crawl.pages_indexed == 0 and crawl.pages_unchanged == 0:
            crawl.status = "failed"
            crawl.error = crawl.error or (
                (crawl.failures or [{}])[0].get("error") or "No page could be read"
            )
        else:
            crawl.status = "completed"
        crawl.finished_at = crawl.heartbeat_at = now()


async def latest_crawls(
    session: AsyncSession, context: TenantContext, knowledge_base_id: uuid.UUID, limit: int = 5
) -> list[KnowledgeCrawl]:
    return list(
        (
            await session.scalars(
                select(KnowledgeCrawl)
                .where(
                    KnowledgeCrawl.tenant_id == context.tenant_id,
                    KnowledgeCrawl.knowledge_base_id == knowledge_base_id,
                )
                .order_by(KnowledgeCrawl.created_at.desc())
                .limit(limit)
            )
        ).all()
    )


async def active_count(session: AsyncSession, context: TenantContext) -> int:
    return int(
        await session.scalar(
            select(func.count())
            .select_from(KnowledgeCrawl)
            .where(
                KnowledgeCrawl.tenant_id == context.tenant_id,
                KnowledgeCrawl.status.in_(ACTIVE),
            )
        )
        or 0
    )
