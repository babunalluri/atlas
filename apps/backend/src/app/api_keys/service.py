"""API keys and service accounts: what the admin pages read and change.

A personal key acts as the admin who made it and dies with their membership. A service
account's keys act as that account, outlive people, and all stop when it's turned off.
Each key's role is limited to what its subject holds when the key is made or edited,
and is capped again on every request (see ``app.auth.api_keys``).
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.api_keys import (
    MCP_SCOPES,
    SUBJECT_SERVICE_ACCOUNT,
    SUBJECT_USER,
    aware,
    key_expired,
    key_roles_for,
    mint_api_key,
)
from app.db.models import (
    ApiKey,
    Department,
    Membership,
    Role,
    ServiceAccount,
    TeamAssignment,
    WingAssignment,
    WorkflowAssignment,
)
from app.db.repositories import TenantRepository
from app.tenancy.ids import new_id

EXPIRING_SOON = timedelta(days=7)


def service_account_user_id(account_id: uuid.UUID | str) -> str:
    """The id a service account acts under (assignments, activities)."""
    return f"sa:{account_id}"


def handle_for(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:60] or "account"
    return f"svc-{slug}"


def key_status(
    key: ApiKey, now: datetime | None = None
) -> Literal["active", "inactive", "expired"]:
    if not key.is_active:
        return "inactive"
    return "expired" if key_expired(key, now) else "active"


@dataclass(frozen=True, slots=True)
class KeyStats:
    keys: int = 0
    active_keys: int = 0
    last_used_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class Subject:
    kind: str  # "personal" or "service_account"
    id: str  # user id, or the service account's id
    name: str
    detail: str
    role: Role | None
    is_active: bool
    found: bool = True

    @property
    def subject_type(self) -> str:
        return SUBJECT_USER if self.kind == "personal" else SUBJECT_SERVICE_ACCOUNT

    @property
    def allowed_roles(self) -> tuple[Role, ...]:
        return key_roles_for(self.role, self.subject_type)


class ServiceAccounts(TenantRepository):
    async def list(self) -> Sequence[ServiceAccount]:
        rows = await self.session.scalars(
            self.scoped(
                select(ServiceAccount).order_by(ServiceAccount.name, ServiceAccount.created_at),
                ServiceAccount,
            )
        )
        return rows.all()

    async def get(self, account_id: uuid.UUID) -> ServiceAccount | None:
        return await self.session.scalar(
            self.scoped(
                select(ServiceAccount).where(ServiceAccount.id == account_id), ServiceAccount
            )
        )

    async def check_department(self, department_id: uuid.UUID | None) -> None:
        if department_id is None:
            return
        found = await self.session.scalar(
            self.scoped(select(Department.id).where(Department.id == department_id), Department)
        )
        if found is None:
            raise LookupError("Department not found")

    async def department_names(self) -> dict[uuid.UUID, str]:
        rows = await self.session.execute(
            self.scoped(select(Department.id, Department.name), Department)
        )
        return {row.id: row.name for row in rows}

    async def key_stats(self) -> dict[str, KeyStats]:
        keys = await self.session.scalars(
            self.scoped(
                select(ApiKey).where(ApiKey.subject_type == SUBJECT_SERVICE_ACCOUNT), ApiKey
            )
        )
        now = datetime.now(UTC)
        stats: dict[str, KeyStats] = {}
        for key in keys:
            current = stats.get(key.subject_id, KeyStats())
            used = aware(key.last_used_at)
            last = current.last_used_at
            stats[key.subject_id] = KeyStats(
                keys=current.keys + 1,
                active_keys=current.active_keys + (key_status(key, now) == "active"),
                last_used_at=max(filter(None, (last, used)), default=None),
            )
        return stats

    async def create(
        self,
        *,
        name: str,
        role: Role,
        department_id: uuid.UUID | None,
        purpose: str,
    ) -> ServiceAccount:
        await self.check_department(department_id)
        account = ServiceAccount(
            id=new_id(),
            tenant_id=self.context.tenant_id,
            name=name,
            role=role,
            department_id=department_id,
            purpose=purpose,
            is_active=True,
            scopes=[],
            created_by=self.context.user_id,
        )
        self.session.add(account)
        await self.session.flush()
        await self.audit(
            action="service_account.create",
            resource_type="service_account",
            resource_id=str(account.id),
            details={"name": name, "role": role.value},
        )
        return account

    async def update(
        self,
        account: ServiceAccount,
        *,
        changes: dict[str, object],
    ) -> ServiceAccount:
        if "department_id" in changes:
            await self.check_department(changes["department_id"])  # type: ignore[arg-type]
        for field, value in changes.items():
            setattr(account, field, value)
        await self.session.flush()
        await self.audit(
            action="service_account.update",
            resource_type="service_account",
            resource_id=str(account.id),
            details={
                key: (value.value if isinstance(value, Role) else str(value))
                for key, value in changes.items()
            },
        )
        return account

    async def remove(self, account: ServiceAccount) -> int:
        """Delete the account, its keys and its assignments. Returns the keys deleted."""
        user_id = service_account_user_id(account.id)
        removed = await delete_keys(
            self.session, self.context.tenant_id, SUBJECT_SERVICE_ACCOUNT, str(account.id)
        )
        for model in (WingAssignment, TeamAssignment, WorkflowAssignment):
            await self.session.execute(
                delete(model).where(
                    model.tenant_id == self.context.tenant_id,
                    model.user_id == user_id,
                )
            )
        await self.session.delete(account)
        await self.session.flush()
        await self.audit(
            action="service_account.delete",
            resource_type="service_account",
            resource_id=str(account.id),
            details={"name": account.name, "keys_deleted": removed},
        )
        return removed


async def delete_keys(
    session: AsyncSession, tenant_id: uuid.UUID, subject_type: str, subject_id: str
) -> int:
    result = await session.execute(
        delete(ApiKey).where(
            ApiKey.tenant_id == tenant_id,
            ApiKey.subject_type == subject_type,
            ApiKey.subject_id == subject_id,
        )
    )
    return int(getattr(result, "rowcount", 0) or 0)


class ApiKeys(TenantRepository):
    async def list(self) -> Sequence[ApiKey]:
        rows = await self.session.scalars(
            self.scoped(select(ApiKey).order_by(ApiKey.created_at.desc()), ApiKey)
        )
        return rows.all()

    async def get(self, key_id: uuid.UUID) -> ApiKey | None:
        return await self.session.scalar(
            self.scoped(select(ApiKey).where(ApiKey.id == key_id), ApiKey)
        )

    async def for_subject(self, subject_type: str, subject_id: str) -> Sequence[ApiKey]:
        rows = await self.session.scalars(
            self.scoped(
                select(ApiKey)
                .where(ApiKey.subject_type == subject_type, ApiKey.subject_id == subject_id)
                .order_by(ApiKey.created_at.desc()),
                ApiKey,
            )
        )
        return rows.all()

    async def me(self) -> Subject | None:
        """The signed-in person as a key subject, if they are a member here."""
        membership = await self.session.scalar(
            self.scoped(
                select(Membership).where(Membership.user_id == self.context.user_id), Membership
            )
        )
        if membership is None or not membership.is_active:
            return None
        return Subject(
            kind="personal",
            id=membership.user_id,
            name=membership.display_name or membership.email or membership.user_id,
            detail=membership.email or "",
            role=membership.role,
            is_active=True,
        )

    async def subjects(self, keys: Iterable[ApiKey]) -> dict[tuple[str, str], Subject]:
        """Who each key acts as, looked up in one go."""
        keys = list(keys)
        user_ids = {k.subject_id for k in keys if k.subject_type == SUBJECT_USER}
        account_ids: set[uuid.UUID] = set()
        for key in keys:
            if key.subject_type == SUBJECT_SERVICE_ACCOUNT:
                try:
                    account_ids.add(uuid.UUID(key.subject_id))
                except ValueError:
                    continue
        found: dict[tuple[str, str], Subject] = {}
        if user_ids:
            members = await self.session.scalars(
                self.scoped(select(Membership).where(Membership.user_id.in_(user_ids)), Membership)
            )
            for member in members:
                found[(SUBJECT_USER, member.user_id)] = Subject(
                    kind="personal",
                    id=member.user_id,
                    name=member.display_name or member.email or member.user_id,
                    detail=member.email or "",
                    role=member.role,
                    is_active=member.is_active,
                )
        if account_ids:
            accounts = await self.session.scalars(
                self.scoped(
                    select(ServiceAccount).where(ServiceAccount.id.in_(account_ids)),
                    ServiceAccount,
                )
            )
            for account in accounts:
                found[(SUBJECT_SERVICE_ACCOUNT, str(account.id))] = Subject(
                    kind="service_account",
                    id=str(account.id),
                    name=account.name,
                    detail=handle_for(account.name),
                    role=account.role,
                    is_active=account.is_active,
                )
        return found

    async def subject_for_key(self, key: ApiKey) -> Subject:
        subject = (await self.subjects([key])).get((key.subject_type, key.subject_id))
        if subject is not None:
            return subject
        return Subject(
            kind="personal" if key.subject_type == SUBJECT_USER else "service_account",
            id=key.subject_id,
            name="Removed",
            detail="",
            role=None,
            is_active=False,
            found=False,
        )

    async def create(
        self,
        *,
        subject: Subject,
        description: str,
        role: Role,
        read_only: bool,
        mcp: bool,
        expires_in_days: int | None,
    ) -> tuple[ApiKey, str]:
        if role not in subject.allowed_roles:
            raise PermissionError("That permission is more than this key's owner has")
        minted = mint_api_key(self.context.tenant_id)
        expires_at = (
            datetime.now(UTC) + timedelta(days=expires_in_days) if expires_in_days else None
        )
        key = ApiKey(
            id=new_id(),
            tenant_id=self.context.tenant_id,
            description=description,
            key_prefix=minted.key_prefix,
            key_hash=minted.key_hash,
            subject_type=subject.subject_type,
            subject_id=subject.id,
            role=role,
            read_only=read_only,
            scopes=list(MCP_SCOPES) if mcp else [],
            is_active=True,
            expires_at=expires_at,
            created_by=self.context.user_id,
        )
        self.session.add(key)
        await self.session.flush()
        await self.audit(
            action="api_key.create",
            resource_type="api_key",
            resource_id=str(key.id),
            details={
                "description": description,
                "acts_as": f"{subject.subject_type}:{subject.id}",
                "role": role.value,
                "read_only": read_only,
                "mcp": mcp,
                "expires_at": expires_at.isoformat() if expires_at else None,
            },
        )
        return key, minted.token

    async def update(self, key: ApiKey, *, changes: dict[str, object]) -> ApiKey:
        if "role" in changes:
            subject = await self.subject_for_key(key)
            if changes["role"] not in subject.allowed_roles:
                raise PermissionError("That permission is more than this key's owner has")
        if "mcp" in changes:
            key.scopes = list(MCP_SCOPES) if changes.pop("mcp") else []
            changes["scopes"] = key.scopes
        for field, value in changes.items():
            setattr(key, field, value)
        await self.session.flush()
        await self.audit(
            action="api_key.update",
            resource_type="api_key",
            resource_id=str(key.id),
            details={
                field: (
                    value.value
                    if isinstance(value, Role)
                    else value.isoformat()
                    if isinstance(value, datetime)
                    else value
                )
                for field, value in changes.items()
            },
        )
        return key

    async def extend(self, key: ApiKey, days: int) -> ApiKey:
        current = aware(key.expires_at)
        if current is None:
            raise ValueError("This key never expires")
        start = max(current, datetime.now(UTC))
        key.expires_at = start + timedelta(days=days)
        await self.session.flush()
        await self.audit(
            action="api_key.extend",
            resource_type="api_key",
            resource_id=str(key.id),
            details={"days": days, "expires_at": key.expires_at.isoformat()},
        )
        return key

    async def remove(self, key: ApiKey) -> None:
        await self.session.delete(key)
        await self.session.flush()
        await self.audit(
            action="api_key.delete",
            resource_type="api_key",
            resource_id=str(key.id),
            details={"description": key.description, "key_prefix": key.key_prefix},
        )
