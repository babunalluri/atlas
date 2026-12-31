"""Memory groups, their people and things (entities) and facts, share requests and recall.

Who sees what:
- A *shared* fact is recalled in every run that reads the group.
- A *personal* fact belongs to one person and is recalled only in their runs.
- Learning writes personal facts. A fact it thinks would help everyone is kept
  personal and *requested* for sharing; an admin approves or rejects it. So no
  one person's conversation can change what everybody else is told.
- Admins write shared facts directly. Every change is audited.
"""

from __future__ import annotations

import hashlib
import re
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from sqlalchemy import Select, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import (
    AgentConfig,
    AgentVersion,
    AuditEvent,
    MemoryEntity,
    MemoryFact,
    MemoryGroup,
    TeamConfig,
    TeamVersion,
)
from app.memory.settings import GroupSettings, effective, overrides_of
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id
from app.training.service import cosine, keyword_score, terms

MAX_GROUPS = 20
MAX_FACT_CHARS = 1000
MAX_FACTS_PER_GROUP = 20_000
MAX_ENTITIES_PER_GROUP = 5000
MAX_PERSONAL_PER_PERSON = 200
MAX_NOTE_CHARS = 500
SCAN_LIMIT = 3000
MAX_EMBED_BATCH = 100
VECTOR_MIN = 0.3
KEYWORD_MIN = 0.25

DEFAULT_SLUG = "workspace"
DEFAULT_NAME = "Workspace memory"
FACT_KINDS = ("preference", "correction", "decision", "procedure", "outcome", "other")
ENTITY_KINDS = ("person", "organization", "product", "place", "project", "concept", "other")
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
RELATION = re.compile(r"[^a-z0-9_]+")
AUDITED = ("memory_group", "memory_fact")


class MemoryProblem(ValueError):
    """A request Atlas refuses; the message is safe to show."""

    def __init__(self, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.status = status


def now() -> datetime:
    return datetime.now(UTC)


def single_spaced(text: str | None) -> str:
    return " ".join((text or "").split())


def fact_key(text: str) -> str:
    """Case, spacing and a final period don't make a different fact (as in impressions)."""
    return hashlib.sha256(single_spaced(text).lower().rstrip(".").rstrip().encode()).hexdigest()


def name_key(text: str) -> str:
    return single_spaced(text).lower()[:200]


def relation_of(text: str | None) -> str:
    return RELATION.sub("_", (text or "").strip().lower()).strip("_")[:64]


def slug_from(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:62]
    return slug if len(slug) >= 2 else f"memory-{slug}".strip("-")


def clean_fact(text: str | None) -> str:
    fact = single_spaced(text)
    if not fact:
        raise MemoryProblem("The fact is empty")
    if len(fact) > MAX_FACT_CHARS:
        raise MemoryProblem(f"A fact is at most {MAX_FACT_CHARS:,} characters")
    return fact


def can_be_remembered(context: TenantContext) -> bool:
    """A signed-in person (not a guest, embed visitor or service account)."""
    return context.principal_type == "user" and not context.is_verified_end_user


@dataclass(frozen=True, slots=True)
class Recalled:
    fact: MemoryFact
    score: float
    by: Literal["meaning", "keywords", "recent"]


def visible_to(user_id: str | None) -> Any:
    """Facts a run for ``user_id`` may recall: shared ones, and the person's own."""
    shared = MemoryFact.scope == "shared"
    if not user_id:
        return shared
    return or_(shared, (MemoryFact.scope == "personal") & (MemoryFact.owner_user_id == user_id))


class MemoryRepository:
    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        self.session = session
        self.context = context
        self.tenant_id = context.tenant_id

    # ---- audit ------------------------------------------------------------------------------

    def audit(
        self, action: str, resource_type: str, resource_id: Any, details: dict[str, Any]
    ) -> None:
        self.session.add(
            AuditEvent(
                id=new_id(),
                tenant_id=self.tenant_id,
                actor_id=self.context.user_id,
                action=action,
                resource_type=resource_type,
                resource_id=str(resource_id),
                details=details,
            )
        )

    async def audit_log(
        self, *, group_id: uuid.UUID | None = None, limit: int = 50, offset: int = 0
    ) -> tuple[list[AuditEvent], int]:
        query = select(AuditEvent).where(
            AuditEvent.tenant_id == self.tenant_id, AuditEvent.resource_type.in_(AUDITED)
        )
        if group_id is not None:
            group = str(group_id)
            query = query.where(
                or_(
                    (AuditEvent.resource_type == "memory_group")
                    & (AuditEvent.resource_id == group),
                    AuditEvent.details["group_id"].as_string() == group,
                )
            )
        total = int(
            await self.session.scalar(select(func.count()).select_from(query.subquery())) or 0
        )
        rows = (
            await self.session.scalars(
                query.order_by(AuditEvent.created_at.desc(), AuditEvent.id)
                .offset(offset)
                .limit(limit)
            )
        ).all()
        return list(rows), total

    # ---- groups -----------------------------------------------------------------------------

    async def ensure_default(self) -> MemoryGroup:
        """The workspace's default group, made on first use."""
        row = await self.session.scalar(
            select(MemoryGroup).where(
                MemoryGroup.tenant_id == self.tenant_id, MemoryGroup.is_default.is_(True)
            )
        )
        if row is not None:
            return row
        try:
            async with self.session.begin_nested():
                row = MemoryGroup(
                    id=new_id(),
                    tenant_id=self.tenant_id,
                    slug=DEFAULT_SLUG,
                    name=DEFAULT_NAME,
                    description="Shared by every agent and team that doesn't choose another group.",
                    is_default=True,
                    settings={},
                    created_by="system",
                )
                self.session.add(row)
                await self.session.flush()
        except IntegrityError:
            row = await self.session.scalar(
                select(MemoryGroup).where(
                    MemoryGroup.tenant_id == self.tenant_id, MemoryGroup.slug == DEFAULT_SLUG
                )
            )
            if row is None:
                raise
            if not row.is_default:
                row.is_default = True
                await self.session.flush()
        await self.session.refresh(row)
        return row

    async def groups(self) -> list[MemoryGroup]:
        await self.ensure_default()
        rows = await self.session.scalars(
            select(MemoryGroup)
            .where(MemoryGroup.tenant_id == self.tenant_id)
            .order_by(MemoryGroup.is_default.desc(), func.lower(MemoryGroup.name))
        )
        return list(rows.all())

    async def get(self, group_id: uuid.UUID) -> MemoryGroup | None:
        return await self.session.scalar(
            select(MemoryGroup).where(
                MemoryGroup.tenant_id == self.tenant_id, MemoryGroup.id == group_id
            )
        )

    async def resolve(self, group_id: uuid.UUID | None) -> MemoryGroup | None:
        """The chosen group, or the default one when none is chosen."""
        if group_id is None:
            return await self.ensure_default()
        return await self.get(group_id)

    async def counts(self, ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, dict[str, int]]:
        out: dict[uuid.UUID, dict[str, int]] = {
            item: {
                "shared": 0,
                "personal": 0,
                "requested": 0,
                "outdated": 0,
                "entities": 0,
                "people": 0,
            }
            for item in ids
        }
        if not ids:
            return out
        rows = await self.session.execute(
            select(
                MemoryFact.group_id,
                MemoryFact.scope,
                MemoryFact.share_status,
                MemoryFact.invalid_at.is_(None),
                func.count(),
            )
            .where(MemoryFact.tenant_id == self.tenant_id, MemoryFact.group_id.in_(ids))
            .group_by(
                MemoryFact.group_id,
                MemoryFact.scope,
                MemoryFact.share_status,
                MemoryFact.invalid_at.is_(None),
            )
        )
        for group_id, scope, share, valid, count in rows.all():
            bucket = out[group_id]
            if not valid:
                bucket["outdated"] += int(count)
                continue
            bucket[scope] += int(count)
            if share == "requested":
                bucket["requested"] += int(count)
        for group_id, count in (
            await self.session.execute(
                select(MemoryEntity.group_id, func.count())
                .where(MemoryEntity.tenant_id == self.tenant_id, MemoryEntity.group_id.in_(ids))
                .group_by(MemoryEntity.group_id)
            )
        ).all():
            out[group_id]["entities"] = int(count)
        for group_id, count in (
            await self.session.execute(
                select(MemoryFact.group_id, func.count(func.distinct(MemoryFact.owner_user_id)))
                .where(
                    MemoryFact.tenant_id == self.tenant_id,
                    MemoryFact.group_id.in_(ids),
                    MemoryFact.scope == "personal",
                    MemoryFact.invalid_at.is_(None),
                )
                .group_by(MemoryFact.group_id)
            )
        ).all():
            out[group_id]["people"] = int(count)
        return out

    async def create(self, *, name: str, slug: str | None, description: str) -> MemoryGroup:
        await self.ensure_default()
        total = int(
            await self.session.scalar(
                select(func.count())
                .select_from(MemoryGroup)
                .where(MemoryGroup.tenant_id == self.tenant_id)
            )
            or 0
        )
        if total >= MAX_GROUPS:
            raise MemoryProblem(f"A workspace can have at most {MAX_GROUPS} memory groups", 409)
        name = single_spaced(name)
        if not name:
            raise MemoryProblem("The name is empty")
        slug = (slug or slug_from(name)).strip().lower()
        if not SLUG.fullmatch(slug):
            raise MemoryProblem(
                "The URL name is 2–63 lower-case letters, numbers or dashes, starting with a "
                "letter or number"
            )
        row = MemoryGroup(
            id=new_id(),
            tenant_id=self.tenant_id,
            slug=slug,
            name=name[:80],
            description=(description or "").strip()[:2000],
            is_default=False,
            settings={},
            created_by=self.context.user_id,
        )
        try:
            async with self.session.begin_nested():
                self.session.add(row)
                await self.session.flush()
        except IntegrityError as exc:
            raise MemoryProblem(f"There is already a memory group called {slug}", 409) from exc
        self.audit("memory.group.create", "memory_group", row.id, {"name": row.name, "slug": slug})
        await self.session.refresh(row)
        return row

    async def update(
        self, row: MemoryGroup, *, name: str | None = None, description: str | None = None
    ) -> MemoryGroup:
        changed: list[str] = []
        if name is not None:
            cleaned = single_spaced(name)
            if not cleaned:
                raise MemoryProblem("The name is empty")
            if cleaned != row.name:
                row.name = cleaned[:80]
                changed.append("name")
        if description is not None and description.strip() != row.description:
            row.description = description.strip()[:2000]
            changed.append("description")
        if changed:
            row.updated_at = now()
            self.audit("memory.group.update", "memory_group", row.id, {"changed": changed})
            await self.session.flush()
            await self.session.refresh(row)
        return row

    async def set_settings(self, row: MemoryGroup, settings: GroupSettings | None) -> MemoryGroup:
        """Save the group's settings (None restores the defaults). Memories are kept."""
        before = dict(row.settings or {})
        row.settings = overrides_of(settings) if settings is not None else {}
        row.updated_at = now()
        changed = sorted(
            set(before) ^ set(row.settings)
            | {key for key in set(before) & set(row.settings) if before[key] != row.settings[key]}
        )
        self.audit(
            "memory.group.restore_defaults" if settings is None else "memory.group.settings",
            "memory_group",
            row.id,
            {"changed": changed},
        )
        await self.session.flush()
        await self.session.refresh(row)
        return row

    def settings_of(self, row: MemoryGroup) -> GroupSettings:
        return effective(row.settings)

    async def delete(self, row: MemoryGroup) -> None:
        if row.is_default:
            raise MemoryProblem("The default memory group can't be deleted", 409)
        users = await used_by(self.session, self.context, row)
        if users:
            names = ", ".join(item["name"] for item in users[:5])
            raise MemoryProblem(f"Still used by {names}. Choose another group there first.", 409)
        self.audit("memory.group.delete", "memory_group", row.id, {"name": row.name})
        await self.session.delete(row)
        await self.session.flush()

    # ---- entities ---------------------------------------------------------------------------

    async def entity(
        self, group: MemoryGroup, name: str, kind: str = "other", summary: str = ""
    ) -> MemoryEntity | None:
        """Find or add an entity by name (None when the name is empty or the group is full)."""
        cleaned = single_spaced(name)[:200]
        if not cleaned:
            return None
        key = name_key(cleaned)
        row = await self.session.scalar(
            select(MemoryEntity).where(
                MemoryEntity.tenant_id == self.tenant_id,
                MemoryEntity.group_id == group.id,
                MemoryEntity.name_key == key,
            )
        )
        kind = kind if kind in ENTITY_KINDS else "other"
        summary = single_spaced(summary)[:500]
        if row is not None:
            if summary and summary != row.summary:
                row.summary = summary
            if row.kind == "other" and kind != "other":
                row.kind = kind
            return row
        count = int(
            await self.session.scalar(
                select(func.count())
                .select_from(MemoryEntity)
                .where(MemoryEntity.tenant_id == self.tenant_id, MemoryEntity.group_id == group.id)
            )
            or 0
        )
        if count >= MAX_ENTITIES_PER_GROUP:
            return None
        row = MemoryEntity(
            id=new_id(),
            tenant_id=self.tenant_id,
            group_id=group.id,
            name=cleaned,
            name_key=key,
            kind=kind,
            summary=summary,
            created_by=self.context.user_id,
        )
        try:
            async with self.session.begin_nested():
                self.session.add(row)
                await self.session.flush()
        except IntegrityError:
            return await self.session.scalar(
                select(MemoryEntity).where(
                    MemoryEntity.tenant_id == self.tenant_id,
                    MemoryEntity.group_id == group.id,
                    MemoryEntity.name_key == key,
                )
            )
        return row

    async def entities(
        self, group: MemoryGroup, *, q: str = "", limit: int = 100, offset: int = 0
    ) -> tuple[list[tuple[MemoryEntity, int]], int]:
        """Entities with how many current facts mention them."""
        query = select(MemoryEntity).where(
            MemoryEntity.tenant_id == self.tenant_id, MemoryEntity.group_id == group.id
        )
        if q.strip():
            query = query.where(MemoryEntity.name_key.contains(name_key(q)))
        total = int(
            await self.session.scalar(select(func.count()).select_from(query.subquery())) or 0
        )
        rows = list(
            (
                await self.session.scalars(
                    query.order_by(MemoryEntity.name_key).offset(offset).limit(limit)
                )
            ).all()
        )
        ids = [row.id for row in rows]
        counts: dict[uuid.UUID, int] = dict.fromkeys(ids, 0)
        if ids:
            for column in (MemoryFact.subject_id, MemoryFact.object_id):
                for entity_id, count in (
                    await self.session.execute(
                        select(column, func.count())
                        .where(
                            MemoryFact.tenant_id == self.tenant_id,
                            MemoryFact.group_id == group.id,
                            MemoryFact.invalid_at.is_(None),
                            column.in_(ids),
                        )
                        .group_by(column)
                    )
                ).all():
                    counts[entity_id] += int(count)
        return [(row, counts[row.id]) for row in rows], total

    async def entity_names(self, ids: Sequence[uuid.UUID | None]) -> dict[uuid.UUID, str]:
        wanted = [item for item in set(ids) if item is not None]
        if not wanted:
            return {}
        rows = await self.session.execute(
            select(MemoryEntity.id, MemoryEntity.name).where(
                MemoryEntity.tenant_id == self.tenant_id, MemoryEntity.id.in_(wanted)
            )
        )
        return {entity_id: name for entity_id, name in rows.all()}

    # ---- facts ------------------------------------------------------------------------------

    def _facts(self, group_id: uuid.UUID) -> Select[tuple[MemoryFact]]:
        return select(MemoryFact).where(
            MemoryFact.tenant_id == self.tenant_id, MemoryFact.group_id == group_id
        )

    async def fact(self, fact_id: uuid.UUID) -> MemoryFact | None:
        return await self.session.scalar(
            select(MemoryFact).where(
                MemoryFact.tenant_id == self.tenant_id, MemoryFact.id == fact_id
            )
        )

    async def facts(
        self,
        group: MemoryGroup,
        *,
        q: str = "",
        scope: str | None = None,
        person: str | None = None,
        entity_id: uuid.UUID | None = None,
        include_outdated: bool = False,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[MemoryFact], int]:
        query = self._facts(group.id)
        if not include_outdated:
            query = query.where(MemoryFact.invalid_at.is_(None))
        if scope in ("shared", "personal"):
            query = query.where(MemoryFact.scope == scope)
        elif scope == "outdated":
            query = query.where(MemoryFact.invalid_at.is_not(None))
        elif scope == "requested":
            query = query.where(MemoryFact.share_status == "requested")
        if person:
            query = query.where(MemoryFact.owner_user_id == person)
        if entity_id is not None:
            query = query.where(
                or_(MemoryFact.subject_id == entity_id, MemoryFact.object_id == entity_id)
            )
        if q.strip():
            query = query.where(func.lower(MemoryFact.fact).contains(single_spaced(q).lower()))
        total = int(
            await self.session.scalar(select(func.count()).select_from(query.subquery())) or 0
        )
        rows = await self.session.scalars(
            query.order_by(MemoryFact.created_at.desc(), MemoryFact.id).offset(offset).limit(limit)
        )
        return list(rows.all()), total

    async def _room_for(self, group: MemoryGroup) -> bool:
        count = int(
            await self.session.scalar(
                select(func.count())
                .select_from(MemoryFact)
                .where(
                    MemoryFact.tenant_id == self.tenant_id,
                    MemoryFact.group_id == group.id,
                    MemoryFact.invalid_at.is_(None),
                )
            )
            or 0
        )
        return count < MAX_FACTS_PER_GROUP

    async def known(self, group: MemoryGroup, text: str, owner: str | None) -> MemoryFact | None:
        """A current fact with the same words that this person (or everyone) already has."""
        return await self.session.scalar(
            self._facts(group.id).where(
                MemoryFact.invalid_at.is_(None),
                MemoryFact.fact_key == fact_key(text),
                visible_to(owner),
            )
        )

    async def add_fact(
        self,
        group: MemoryGroup,
        *,
        text: str,
        kind: str = "other",
        subject: str = "",
        relation: str = "",
        obj: str = "",
        scope: str = "shared",
        owner: str | None = None,
        origin: str = "admin",
        source_type: str | None = None,
        source_id: uuid.UUID | None = None,
        source_activity_id: uuid.UUID | None = None,
        request_share: bool = False,
        replaces: MemoryFact | None = None,
        audit: bool = True,
    ) -> MemoryFact:
        fact = clean_fact(text)
        if scope == "personal" and not owner:
            raise MemoryProblem("A personal fact needs the person it belongs to")
        if await self.known(group, fact, owner if scope == "personal" else None) is not None:
            raise MemoryProblem("That fact is already remembered", 409)
        if not await self._room_for(group):
            raise MemoryProblem(
                f"{group.name} already holds {MAX_FACTS_PER_GROUP:,} facts. Remove some first.", 409
            )
        subject_row = await self.entity(group, subject) if subject else None
        object_row = await self.entity(group, obj) if obj else None
        stamp = now()
        row = MemoryFact(
            id=new_id(),
            tenant_id=self.tenant_id,
            group_id=group.id,
            fact=fact,
            fact_key=fact_key(fact),
            kind=kind if kind in FACT_KINDS else "other",
            subject_id=subject_row.id if subject_row else None,
            relation=relation_of(relation) if subject_row else "",
            object_id=object_row.id if object_row else None,
            scope=scope,
            owner_user_id=owner if scope == "personal" else None,
            origin=origin,
            source_type=source_type,
            source_id=source_id,
            source_activity_id=source_activity_id,
            share_status="requested" if request_share and scope == "personal" else "none",
            share_requested_at=stamp if request_share and scope == "personal" else None,
            replaces_id=replaces.id
            if replaces is not None and replaces.scope == "shared"
            else None,
            valid_at=stamp,
            created_by=self.context.user_id if origin == "admin" else "learning",
            updated_by=self.context.user_id if origin == "admin" else "learning",
        )
        self.session.add(row)
        await self.session.flush()
        if audit:
            self.audit(
                "memory.fact.create",
                "memory_fact",
                row.id,
                {"group_id": str(group.id), "scope": scope, "origin": origin},
            )
        if scope == "personal" and owner:
            await self._keep_newest(group, owner)
        await self.session.refresh(row)
        return row

    async def _keep_newest(self, group: MemoryGroup, owner: str) -> None:
        """A person keeps at most MAX_PERSONAL_PER_PERSON current learned facts per group."""
        rows = list(
            (
                await self.session.scalars(
                    self._facts(group.id)
                    .where(
                        MemoryFact.invalid_at.is_(None),
                        MemoryFact.scope == "personal",
                        MemoryFact.owner_user_id == owner,
                        MemoryFact.origin == "learned",
                    )
                    .order_by(MemoryFact.created_at.desc(), MemoryFact.id)
                    .offset(MAX_PERSONAL_PER_PERSON)
                )
            ).all()
        )
        for row in rows:
            await self.session.delete(row)

    async def edit_fact(
        self, row: MemoryFact, *, text: str | None = None, kind: str | None = None
    ) -> MemoryFact:
        changed: list[str] = []
        if text is not None:
            fact = clean_fact(text)
            if fact != row.fact:
                row.fact = fact
                row.fact_key = fact_key(fact)
                row.embedding = None
                row.embedded_hash = None
                changed.append("fact")
        if kind is not None and kind in FACT_KINDS and kind != row.kind:
            row.kind = kind
            changed.append("kind")
        if changed:
            row.updated_by = self.context.user_id
            row.updated_at = now()
            self.audit(
                "memory.fact.update",
                "memory_fact",
                row.id,
                {"group_id": str(row.group_id), "changed": changed},
            )
            await self.session.flush()
            await self.session.refresh(row)
        return row

    async def mark_outdated(
        self, row: MemoryFact, *, by: str | None = None, audit: bool = True
    ) -> MemoryFact:
        if row.invalid_at is None:
            row.invalid_at = now()
            row.invalidated_by = (by or self.context.user_id)[:255]
            if row.share_status == "requested":
                row.share_status = "none"
            row.updated_at = now()
            if audit:
                self.audit(
                    "memory.fact.outdated",
                    "memory_fact",
                    row.id,
                    {"group_id": str(row.group_id)},
                )
            await self.session.flush()
            await self.session.refresh(row)
        return row

    async def restore(self, row: MemoryFact) -> MemoryFact:
        if row.invalid_at is not None:
            if await self.known_except(row) is not None:
                raise MemoryProblem("The same fact is already current", 409)
            row.invalid_at = None
            row.invalidated_by = None
            row.updated_at = now()
            self.audit(
                "memory.fact.restore", "memory_fact", row.id, {"group_id": str(row.group_id)}
            )
            await self.session.flush()
            await self.session.refresh(row)
        return row

    async def known_except(self, row: MemoryFact) -> MemoryFact | None:
        return await self.session.scalar(
            self._facts(row.group_id).where(
                MemoryFact.invalid_at.is_(None),
                MemoryFact.fact_key == row.fact_key,
                MemoryFact.id != row.id,
                visible_to(row.owner_user_id if row.scope == "personal" else None),
            )
        )

    async def delete_fact(self, row: MemoryFact, *, action: str = "memory.fact.delete") -> None:
        self.audit(
            action, "memory_fact", row.id, {"group_id": str(row.group_id), "scope": row.scope}
        )
        await self.session.delete(row)
        await self.session.flush()

    # ---- share requests ---------------------------------------------------------------------

    async def requests(
        self, *, status: str = "requested", limit: int = 50, offset: int = 0
    ) -> tuple[list[MemoryFact], int]:
        query = select(MemoryFact).where(
            MemoryFact.tenant_id == self.tenant_id, MemoryFact.share_status == status
        )
        if status == "requested":
            query = query.where(MemoryFact.invalid_at.is_(None))
        total = int(
            await self.session.scalar(select(func.count()).select_from(query.subquery())) or 0
        )
        order = (
            MemoryFact.share_requested_at.asc()
            if status == "requested"
            else MemoryFact.share_decided_at.desc()
        )
        rows = await self.session.scalars(
            query.order_by(order, MemoryFact.id).offset(offset).limit(limit)
        )
        return list(rows.all()), total

    async def decide(self, row: MemoryFact, *, approve: bool, note: str = "") -> MemoryFact:
        if row.share_status != "requested" or row.invalid_at is not None:
            raise MemoryProblem("This fact isn't waiting to be shared", 409)
        note = single_spaced(note)[:MAX_NOTE_CHARS]
        stamp = now()
        row.share_decided_by = self.context.user_id
        row.share_decided_at = stamp
        row.share_note = note
        replaced: MemoryFact | None = None
        if approve:
            duplicate = await self.session.scalar(
                self._facts(row.group_id).where(
                    MemoryFact.invalid_at.is_(None),
                    MemoryFact.scope == "shared",
                    MemoryFact.fact_key == row.fact_key,
                )
            )
            if duplicate is not None:
                raise MemoryProblem(
                    "Everyone already has this fact; reject the request instead", 409
                )
            row.share_status = "approved"
            row.scope = "shared"
            if row.replaces_id is not None:
                replaced = await self.fact(row.replaces_id)
                if replaced is not None and replaced.invalid_at is None:
                    replaced.invalid_at = stamp
                    replaced.invalidated_by = f"fact:{row.id}"
        else:
            row.share_status = "rejected"
        row.updated_at = stamp
        self.audit(
            "memory.share.approve" if approve else "memory.share.reject",
            "memory_fact",
            row.id,
            {
                "group_id": str(row.group_id),
                "note": note,
                **({"replaced": str(replaced.id)} if replaced is not None else {}),
            },
        )
        await self.session.flush()
        await self.session.refresh(row)
        return row

    # ---- a person's own view ----------------------------------------------------------------

    async def mine(self, user_id: str) -> list[MemoryFact]:
        rows = await self.session.scalars(
            select(MemoryFact)
            .where(
                MemoryFact.tenant_id == self.tenant_id,
                MemoryFact.scope == "personal",
                MemoryFact.owner_user_id == user_id,
                MemoryFact.invalid_at.is_(None),
            )
            .order_by(MemoryFact.created_at.desc(), MemoryFact.id)
            .limit(500)
        )
        return list(rows.all())

    # ---- recall -----------------------------------------------------------------------------

    async def recall(
        self,
        group: MemoryGroup,
        query: str,
        *,
        user_id: str | None,
        vector: list[float] | None = None,
        settings: GroupSettings | None = None,
    ) -> list[Recalled]:
        """The facts closest to ``query`` this person may see, within the group's limits."""
        settings = settings or self.settings_of(group)
        picked = await self.rank(
            group,
            query,
            user_id=user_id,
            vector=vector,
            limit=settings.max_facts,
            max_chars=settings.max_retrieval_chars,
        )
        if picked:
            await self.session.execute(
                update(MemoryFact)
                .where(
                    MemoryFact.tenant_id == self.tenant_id,
                    MemoryFact.id.in_([item.fact.id for item in picked]),
                )
                .values(use_count=MemoryFact.use_count + 1, last_used_at=now())
                .execution_options(synchronize_session=False)
            )
        return picked

    async def rank(
        self,
        group: MemoryGroup,
        query: str,
        *,
        user_id: str | None,
        vector: list[float] | None = None,
        limit: int = 8,
        max_chars: int = 6000,
        within: bool = False,
    ) -> list[Recalled]:
        """Current facts this person may see, closest to ``query`` first (nothing changes).

        ``within`` is for a long text (a conversation): a fact scores by how much of
        it the text mentions, not by how much of the text the fact covers.
        """
        base = self._facts(group.id).where(MemoryFact.invalid_at.is_(None), visible_to(user_id))
        found: dict[uuid.UUID, Recalled] = {}
        postgres = bool(self.session.bind and self.session.bind.dialect.name == "postgresql")
        if vector is not None and postgres:
            distance = MemoryFact.embedding.cosine_distance(vector)
            for row, value in (
                await self.session.execute(
                    base.add_columns(distance.label("distance"))
                    .where(MemoryFact.embedding.is_not(None))
                    .order_by(distance)
                    .limit(max(limit * 4, 20))
                )
            ).all():
                score = max(0.0, 1.0 - float(value))
                if score >= VECTOR_MIN:
                    found[row.id] = Recalled(row, score, "meaning")
        query_terms = terms(query)
        names = await self._entity_text(group)
        rows = (
            await self.session.scalars(
                base.order_by(MemoryFact.created_at.desc()).limit(SCAN_LIMIT)
            )
        ).all()
        for row in rows:
            if row.id in found:
                continue
            if vector is not None and not postgres and row.embedding is not None:
                score = cosine(vector, list(row.embedding))
                if score >= VECTOR_MIN:
                    found[row.id] = Recalled(row, score, "meaning")
                continue
            words = " ".join(
                part
                for part in (row.fact, names.get(row.subject_id), names.get(row.object_id))
                if part
            )
            score = (
                keyword_score(terms(words), query) if within else keyword_score(query_terms, words)
            )
            if score >= KEYWORD_MIN:
                found[row.id] = Recalled(row, score, "keywords")
        ranked = sorted(found.values(), key=lambda item: item.score, reverse=True)
        picked: list[Recalled] = []
        used = 0
        for item in ranked:
            if len(picked) >= limit:
                break
            size = len(item.fact.fact) + 40
            if used + size > max_chars:
                continue
            picked.append(item)
            used += size
        return picked

    async def _entity_text(self, group: MemoryGroup) -> dict[uuid.UUID | None, str]:
        rows = await self.session.execute(
            select(MemoryEntity.id, MemoryEntity.name)
            .where(MemoryEntity.tenant_id == self.tenant_id, MemoryEntity.group_id == group.id)
            .limit(SCAN_LIMIT)
        )
        return {entity_id: name for entity_id, name in rows.all()}

    async def embed_missing(self, group: MemoryGroup, embedder: Any) -> int:
        """Make embeddings for current facts that lack one (at most 100 a call)."""
        rows = list(
            (
                await self.session.scalars(
                    self._facts(group.id)
                    .where(
                        MemoryFact.invalid_at.is_(None),
                        or_(
                            MemoryFact.embedding.is_(None),
                            MemoryFact.embedded_hash != MemoryFact.fact_key,
                            MemoryFact.embedded_hash.is_(None),
                        ),
                    )
                    .limit(MAX_EMBED_BATCH)
                )
            ).all()
        )
        if not rows or not getattr(embedder, "available", False):
            return 0
        vectors = await embedder.embed([row.fact for row in rows])
        for row, vector in zip(rows, vectors, strict=True):
            row.embedding = vector
            row.embedded_hash = row.fact_key
        await self.session.flush()
        return len(rows)


# ---- agents and teams using a group ----------------------------------------------------------


def _uses(settings: dict[str, Any] | None, group: MemoryGroup) -> tuple[bool, bool] | None:
    """(learning, retrieval) when these settings use the group, else None."""
    values = settings or {}
    learning = bool(values.get("memory_learning"))
    retrieval = bool(values.get("memory_retrieval"))
    if not (learning or retrieval):
        return None
    chosen = values.get("memory_group_id")
    if (chosen is None and group.is_default) or str(chosen) == str(group.id):
        return learning, retrieval
    return None


async def used_by(
    session: AsyncSession, context: TenantContext, group: MemoryGroup
) -> list[dict[str, Any]]:
    """Agents and teams whose live or draft version learns into or recalls from the group."""
    tid = context.tenant_id
    found: dict[uuid.UUID, dict[str, Any]] = {}
    for kind, config, version, link in (
        ("agent", AgentConfig, AgentVersion, AgentVersion.agent_config_id),
        ("team", TeamConfig, TeamVersion, TeamVersion.team_config_id),
    ):
        rows = (
            await session.execute(
                select(config.id, config.name, version.settings)
                .join(version, link == config.id)
                .where(
                    config.tenant_id == tid,
                    version.tenant_id == tid,
                    (version.id == config.published_version_id) | (version.status == "draft"),
                )
            )
        ).all()
        for config_id, name, settings in rows:
            uses = _uses(settings, group)
            if uses is None:
                continue
            current = found.get(config_id)
            found[config_id] = {
                "id": config_id,
                "name": name,
                "kind": kind,
                "learning": uses[0] or bool(current and current["learning"]),
                "retrieval": uses[1] or bool(current and current["retrieval"]),
            }
    return sorted(found.values(), key=lambda item: (item["kind"], item["name"].lower()))


async def check_group(
    session: AsyncSession, context: TenantContext, group_id: uuid.UUID | None
) -> None:
    """LookupError when ``group_id`` isn't one of this workspace's memory groups."""
    if group_id is None:
        return
    found = await session.scalar(
        select(MemoryGroup.id).where(
            MemoryGroup.tenant_id == context.tenant_id, MemoryGroup.id == group_id
        )
    )
    if found is None:
        raise LookupError("Memory group not found")
