"""Storages: workspace databases of tables and JSON records (admin side and attachments)."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import (
    AgentConfig,
    AgentVersion,
    AuditEvent,
    Storage,
    StorageRecord,
    StorageTable,
    TeamConfig,
    TeamVersion,
)
from app.storages.engine import MB, Engine, hold_cap_lock
from app.storages.language import QueryError
from app.storages.schema import STORAGE_NAME
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

MAX_STORAGES = 50
MAX_PER_TARGET = 10
DEFAULT_QUOTA_MB = 100
MAX_QUOTA_MB = 10240


class StorageProblem(ValueError):
    """A refusal to show as is; ``status`` is the HTTP status it maps to."""

    def __init__(self, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.status = status


def check_name(name: str) -> str:
    name = (name or "").strip()
    if not STORAGE_NAME.fullmatch(name):
        raise StorageProblem(
            "The name is 2–63 lowercase letters, numbers, - or _, starting with a letter "
            "(agents use it to find the storage)."
        )
    return name


class StorageRepository:
    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        self.session = session
        self.context = context
        self.tenant_id = context.tenant_id

    def audit(self, action: str, resource_id: str, details: dict[str, Any]) -> None:
        self.session.add(
            AuditEvent(
                id=new_id(),
                tenant_id=self.tenant_id,
                actor_id=self.context.user_id,
                action=action,
                resource_type="storage",
                resource_id=resource_id,
                details=details,
            )
        )

    def engine(self, storage: Storage, **kwargs: Any) -> Engine:
        return Engine(self.session, storage, actor=self.context.user_id, **kwargs)

    async def get(self, storage_id: uuid.UUID) -> Storage | None:
        return await self.session.scalar(
            select(Storage).where(Storage.tenant_id == self.tenant_id, Storage.id == storage_id)
        )

    async def search(self, q: str = "") -> list[Storage]:
        query = select(Storage).where(Storage.tenant_id == self.tenant_id)
        if q.strip():
            like = f"%{q.strip().lower()}%"
            query = query.where(
                or_(
                    func.lower(Storage.name).like(like),
                    func.lower(Storage.display_name).like(like),
                    func.lower(Storage.description).like(like),
                )
            )
        return list((await self.session.scalars(query.order_by(Storage.name))).all())

    async def counts(self, ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, tuple[int, int]]:
        """(tables, records) per storage."""
        if not ids:
            return {}
        rows = (
            await self.session.execute(
                select(
                    StorageTable.storage_id,
                    func.count(StorageTable.id),
                    func.coalesce(func.sum(StorageTable.record_count), 0),
                )
                .where(StorageTable.tenant_id == self.tenant_id, StorageTable.storage_id.in_(ids))
                .group_by(StorageTable.storage_id)
            )
        ).all()
        return {row[0]: (int(row[1]), int(row[2])) for row in rows}

    async def create(
        self,
        *,
        name: str,
        display_name: str,
        description: str,
        schema_mode: str,
        quota_mb: int,
    ) -> Storage:
        name = check_name(name)
        await hold_cap_lock(self.session, f"storages:{self.tenant_id}")
        total = await self.session.scalar(
            select(func.count()).select_from(Storage).where(Storage.tenant_id == self.tenant_id)
        )
        if int(total or 0) >= MAX_STORAGES:
            raise StorageProblem(f"A workspace has at most {MAX_STORAGES} storages.")
        taken = await self.session.scalar(
            select(Storage.id).where(Storage.tenant_id == self.tenant_id, Storage.name == name)
        )
        if taken is not None:
            raise StorageProblem(f"There is already a storage named {name}.", 409)
        storage = Storage(
            id=new_id(),
            tenant_id=self.tenant_id,
            name=name,
            display_name=display_name.strip()[:120] or name,
            description=description.strip(),
            schema_mode=schema_mode,
            quota_mb=quota_mb,
            active=True,
            used_bytes=0,
            created_by=self.context.user_id,
        )
        self.session.add(storage)
        await self.session.flush()
        await self.session.refresh(storage)
        self.audit(
            "storage.create",
            str(storage.id),
            {"name": name, "schema_mode": schema_mode, "quota_mb": quota_mb},
        )
        return storage

    async def update(
        self,
        storage: Storage,
        *,
        display_name: str | None = None,
        description: str | None = None,
        active: bool | None = None,
        quota_mb: int | None = None,
        schema_mode: str | None = None,
    ) -> Storage:
        changed: dict[str, Any] = {}
        if display_name is not None and display_name.strip() != storage.display_name:
            storage.display_name = display_name.strip()[:120] or storage.name
            changed["display_name"] = storage.display_name
        if description is not None and description.strip() != storage.description:
            storage.description = description.strip()
            changed["description"] = True
        if active is not None and active != storage.active:
            storage.active = active
            changed["active"] = active
        if schema_mode is not None and schema_mode != storage.schema_mode:
            storage.schema_mode = schema_mode
            changed["schema_mode"] = schema_mode
        if quota_mb is not None and quota_mb != storage.quota_mb:
            if quota_mb * MB < storage.used_bytes:
                used = max(1, -(-storage.used_bytes // MB))
                raise StorageProblem(
                    f"The quota can't be below what's already stored (about {used} MB)."
                )
            storage.quota_mb = quota_mb
            changed["quota_mb"] = quota_mb
        if changed:
            await self.session.flush()
            await self.session.refresh(storage)
            self.audit("storage.update", str(storage.id), changed)
        return storage

    async def delete(self, storage: Storage) -> None:
        """Delete the storage with every table and record in it."""
        for model in (StorageRecord, StorageTable):
            await self.session.execute(
                delete(model)
                .where(model.tenant_id == self.tenant_id, model.storage_id == storage.id)
                .execution_options(synchronize_session=False)
            )
        self.audit(
            "storage.delete", str(storage.id), {"name": storage.name, "bytes": storage.used_bytes}
        )
        await self.session.delete(storage)
        await self.session.flush()


# ---- attaching storages to agents and teams --------------------------------------------------


async def check_ids(
    session: AsyncSession, context: TenantContext, ids: Sequence[uuid.UUID]
) -> list[uuid.UUID]:
    """The ids, de-duplicated, or LookupError if any isn't this workspace's storage."""
    unique = list(dict.fromkeys(ids))
    if len(unique) > MAX_PER_TARGET:
        raise ValueError(f"Attach at most {MAX_PER_TARGET} storages")
    if not unique:
        return []
    found = set(
        (
            await session.scalars(
                select(Storage.id).where(
                    Storage.tenant_id == context.tenant_id, Storage.id.in_(unique)
                )
            )
        ).all()
    )
    if len(found) != len(unique):
        raise LookupError("Storage not found")
    return unique


def _has(settings: dict[str, Any] | None, storage_id: uuid.UUID) -> bool:
    """The Storage switch is on, for every storage or with this one chosen."""
    values = settings or {}
    if not values.get("storage"):
        return False
    if values.get("storage_scope", "all") != "selected":
        return True
    return str(storage_id) in {str(item) for item in values.get("storage_ids") or []}


async def used_by(
    session: AsyncSession, context: TenantContext, storage_id: uuid.UUID
) -> list[dict[str, Any]]:
    """Agents and teams whose live or draft version uses this storage."""
    tid = context.tenant_id
    found: dict[uuid.UUID, dict[str, Any]] = {}
    agent_rows = (
        await session.execute(
            select(AgentConfig.id, AgentConfig.name, AgentVersion.settings)
            .join(AgentVersion, AgentVersion.agent_config_id == AgentConfig.id)
            .where(
                AgentConfig.tenant_id == tid,
                AgentVersion.tenant_id == tid,
                (AgentVersion.id == AgentConfig.published_version_id)
                | (AgentVersion.status == "draft"),
            )
        )
    ).all()
    for config_id, name, settings in agent_rows:
        if _has(settings, storage_id):
            write = bool((settings or {}).get("storage_write"))
            current = found.get(config_id)
            found[config_id] = {
                "id": config_id,
                "name": name,
                "kind": "agent",
                "write": write or bool(current and current["write"]),
            }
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
        if _has(settings, storage_id):
            write = bool((settings or {}).get("storage_write"))
            current = found.get(config_id)
            found[config_id] = {
                "id": config_id,
                "name": name,
                "kind": "team",
                "write": write or bool(current and current["write"]),
            }
    return sorted(found.values(), key=lambda item: (item["kind"], item["name"].lower()))


__all__ = [
    "DEFAULT_QUOTA_MB",
    "MAX_QUOTA_MB",
    "QueryError",
    "StorageProblem",
    "StorageRepository",
    "check_ids",
    "check_name",
    "used_by",
]
