"""Platform Secrets: values the platform shares with every org (platform admins only).

Each value has an exposure:

- ``platform_tools``: only the platform's own tools (the source-controlled Python tools in
  ``app.tools.custom``) receive it, as ``context.pv["NAME"]``. Org code never sees it.
- ``all_tools``: platform tools, and the org's own Python tools that name it, as
  ``self.pv["NAME"]``.

``tools`` limits which platform tools receive it (empty: all of them). An org can save its
own value under the same name: its own tools then read the org's value. Platform tools keep
the platform's value unless ``org_override`` allows the org's to replace it, because an org
could otherwise point a platform tool, and the platform secrets it sends along, at a server
of its choosing.

Secret values are encrypted and never returned; variable values are shown. Every change is
in the platform audit log, by name, never with the value.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Sequence
from typing import Literal

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.settings import Settings
from app.db.models import AuthUser, OrgVariable, PlatformAuditEvent, PlatformVariable, Tenant
from app.db.session import apply_tenant_guc
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id
from app.variables import (
    Kind,
    OrgVariables,
    VariableError,
    check_name,
    check_value,
    encrypt,
    plain_value,
    platform_variables,
)

logger = logging.getLogger(__name__)

Exposure = Literal["platform_tools", "all_tools"]
EXPOSURES: tuple[Exposure, ...] = ("platform_tools", "all_tools")
MAX_PLATFORM_VALUES = 200
MAX_DESCRIPTION = 500
MAX_TOOLS = 50


def platform_tools() -> dict[str, str]:
    """The platform's own tools a value can be limited to: key → label."""
    from app.tools.custom import CUSTOM_TOOL_SPECS

    return {spec.key: spec.label for spec in CUSTOM_TOOL_SPECS}


def check_tools(tools: Sequence[str]) -> list[str]:
    known = platform_tools()
    cleaned: list[str] = []
    for key in tools:
        key = key.strip()
        if key not in known:
            raise VariableError(f"{key or 'That'} is not a platform tool")
        if key not in cleaned:
            cleaned.append(key)
    if len(cleaned) > MAX_TOOLS:
        raise VariableError(f"Up to {MAX_TOOLS} tools")
    return sorted(cleaned)


def check_description(description: str) -> str:
    cleaned = description.strip()
    if len(cleaned) > MAX_DESCRIPTION:
        raise VariableError(f"Description is longer than {MAX_DESCRIPTION} characters")
    return cleaned


def check_exposure(exposure: str) -> Exposure:
    if exposure not in EXPOSURES:
        raise VariableError("Exposure must be platform_tools or all_tools")
    return exposure


class PlatformValues:
    """Create, change and delete platform values. Callers must be platform admins."""

    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        self.session = session
        self.context = context

    async def list(self, kind: Kind | None = None) -> list[PlatformVariable]:
        rows = await platform_variables(self.session)
        return [row for row in rows if kind is None or row.kind == kind]

    async def get(self, value_id: uuid.UUID) -> PlatformVariable | None:
        return await self.session.get(PlatformVariable, value_id)

    async def named(self, name: str) -> PlatformVariable | None:
        return await self.session.scalar(
            select(PlatformVariable).where(func.lower(PlatformVariable.name) == name.lower())
        )

    async def create(
        self,
        *,
        name: str,
        kind: Kind,
        value: str,
        description: str = "",
        exposure: str = "platform_tools",
        tools: Sequence[str] = (),
        org_override: bool = False,
        settings: Settings | None = None,
    ) -> PlatformVariable:
        name = check_name(name)
        value = check_value(value)
        row = PlatformVariable(
            id=new_id(),
            name=name,
            kind=kind,
            description=check_description(description),
            exposure=check_exposure(exposure),
            tools=check_tools(tools),
            org_override=org_override,
            created_by=self.context.user_id,
            updated_by=self.context.user_id,
        )
        if await self.named(name) is not None:
            raise VariableError(f"{name} already exists")
        count = await self.session.scalar(select(func.count()).select_from(PlatformVariable))
        if (count or 0) >= MAX_PLATFORM_VALUES:
            raise VariableError(f"The platform can keep up to {MAX_PLATFORM_VALUES} values")
        await _store(row, value, settings)
        self.session.add(row)
        await self.session.flush()
        self._audit(f"platform_{kind}.create", row)
        return row

    async def update(
        self,
        row: PlatformVariable,
        *,
        value: str | None,
        description: str,
        exposure: str,
        tools: Sequence[str],
        org_override: bool,
        settings: Settings | None = None,
    ) -> PlatformVariable:
        """``value`` None keeps the current one (a secret is never shown, so never re-sent)."""
        changes = {
            "description": check_description(description),
            "exposure": check_exposure(exposure),
            "tools": check_tools(tools),
            "org_override": org_override,
        }
        if value is not None:
            await _store(row, check_value(value), settings)
        row.description = changes["description"]  # type: ignore[assignment]
        row.exposure = changes["exposure"]  # type: ignore[assignment]
        row.tools = changes["tools"]  # type: ignore[assignment]
        row.org_override = org_override
        row.updated_by = self.context.user_id
        row.updated_at = func.now()
        await self.session.flush()
        await self.session.refresh(row)
        self._audit(f"platform_{row.kind}.update", row, value_changed=value is not None)
        return row

    async def delete(self, row: PlatformVariable) -> None:
        self._audit(f"platform_{row.kind}.delete", row)
        await self.session.delete(row)
        await self.session.flush()

    def _audit(self, action: str, row: PlatformVariable, **extra: object) -> None:
        self.session.add(
            PlatformAuditEvent(
                id=new_id(),
                actor_id=self.context.user_id,
                action=action,
                tenant_id=None,
                details={
                    "name": row.name,
                    "exposure": row.exposure,
                    "tools": list(row.tools or []),
                    "org_override": row.org_override,
                    **extra,
                },
            )
        )


async def _store(row: PlatformVariable, value: str, settings: Settings | None) -> None:
    if row.kind == "secret":
        envelope = await encrypt(value, settings)
        row.encrypted_value = envelope.ciphertext
        row.key_version = envelope.key_version
        row.value = None
    else:
        row.value = value
        row.encrypted_value = None
        row.key_version = None


async def orgs_with_own_value(session: AsyncSession) -> dict[str, int]:
    """For each name, how many orgs keep their own value under it.

    Org values sit under row-level security, so this reads one org at a time.
    """
    counts: dict[str, int] = {}
    tenant_ids = list(await session.scalars(select(Tenant.id)))
    current = session.info.get("tenant_id")
    try:
        for tenant_id in tenant_ids:
            await apply_tenant_guc(session, tenant_id)
            names = await session.scalars(
                select(OrgVariable.name).where(OrgVariable.tenant_id == tenant_id)
            )
            for name in set(names):
                counts[name] = counts.get(name, 0) + 1
    finally:
        if current is not None:
            await apply_tenant_guc(session, current)
        else:
            if session.bind and session.bind.dialect.name == "postgresql":
                await session.execute(text("SELECT set_config('app.tenant_id', '', true)"))
            session.info.pop("tenant_id", None)
    return counts


async def admin_labels(session: AsyncSession, user_ids: Sequence[str]) -> dict[str, str]:
    """Display names for the platform admins who changed values."""
    ids: list[uuid.UUID] = []
    for user_id in set(user_ids):
        try:
            ids.append(uuid.UUID(user_id))
        except ValueError:
            continue
    if not ids:
        return {}
    rows = await session.scalars(select(AuthUser).where(AuthUser.id.in_(ids)))
    return {str(row.id): row.display_name or row.email for row in rows}


async def load_platform_tool_values(
    session: AsyncSession,
    context: TenantContext,
    tool_key: str,
    *,
    settings: Settings | None = None,
) -> dict[str, str]:
    """The values one platform tool receives as ``pv`` while running for this org."""
    rows = [
        row for row in await platform_variables(session) if not row.tools or tool_key in row.tools
    ]
    own: dict[str, OrgVariable] = {}
    if any(row.org_override for row in rows):
        own = {row.name: row for row in await OrgVariables(session, context).list()}
    values: dict[str, str] = {}
    for row in rows:
        source: OrgVariable | PlatformVariable = own.get(row.name, row) if row.org_override else row
        try:
            values[row.name] = await plain_value(source, settings)
        except Exception:  # an unreadable value is left out, not fatal to the run
            logger.warning("Could not decrypt %s value %s", source.kind, source.id)
    return values
