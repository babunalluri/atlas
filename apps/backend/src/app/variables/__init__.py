"""Secrets & Variables: org values for tools, and platform values shared by every org.

An org's Python tools read these as ``self.pv["NAME"]`` (or ``ctx.settings``). A tool
receives only the values whose names appear in its own code, so a tool that returns
its settings can't leak the org's other secrets. Order, lowest first: platform value
(when exposed to all tools) → the org's own value → the tool's settings → its
credential → the running person's vault.
"""

from __future__ import annotations

import asyncio
import logging
import re
import uuid
from collections.abc import Mapping
from typing import Literal

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.settings import Settings, get_settings
from app.credentials.provider import (
    AwsKmsCipher,
    CredentialCipher,
    EncryptedEnvelope,
    LocalFernetCipher,
)
from app.db.models import OrgVariable, PlatformVariable
from app.db.repositories import TenantRepository
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = logging.getLogger(__name__)

Kind = Literal["secret", "variable"]
NAME_PATTERN = r"^[A-Za-z_][A-Za-z0-9_-]{0,63}$"
NAME_RE = re.compile(NAME_PATTERN)
NAME_RULE = (
    "Name must start with a letter or underscore and use only letters, numbers, "
    "underscores and hyphens (64 at most)"
)
# Keys the platform sets on a tool's settings itself.
RESERVED_NAMES = frozenset({"storage_access"})
MAX_ORG_VALUES = 200
MAX_VALUE_LENGTH = 16_384


class VariableError(ValueError):
    """A request the caller can fix (shown to them as is)."""


def check_name(name: str) -> str:
    cleaned = name.strip()
    if not NAME_RE.match(cleaned):
        raise VariableError(NAME_RULE)
    if cleaned.lower() in RESERVED_NAMES:
        raise VariableError(f"{cleaned} is reserved")
    return cleaned


def check_value(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise VariableError("Value cannot be empty")
    if len(cleaned) > MAX_VALUE_LENGTH:
        raise VariableError(f"Value is longer than {MAX_VALUE_LENGTH} characters")
    return cleaned


def cipher_for(settings: Settings) -> CredentialCipher:
    if settings.aws_kms_key_id:
        return AwsKmsCipher(settings.aws_kms_key_id, settings.aws_region)
    return LocalFernetCipher(
        settings.encryption_key.get_secret_value(),
        settings.encryption_key_version,
        previous_keys=settings.encryption_previous_keys,
    )


async def encrypt(value: str, settings: Settings | None = None) -> EncryptedEnvelope:
    cipher = cipher_for(settings or get_settings())
    if isinstance(cipher, AwsKmsCipher):
        return await cipher.aencrypt(value)
    return await asyncio.to_thread(cipher.encrypt, value)


async def decrypt(
    ciphertext: str, key_version: str, settings: Settings | None = None
) -> str:
    cipher = cipher_for(settings or get_settings())
    envelope = EncryptedEnvelope(ciphertext, key_version)
    if isinstance(cipher, AwsKmsCipher):
        return await cipher.adecrypt(envelope)
    return await asyncio.to_thread(cipher.decrypt, envelope)


async def plain_value(
    row: OrgVariable | PlatformVariable, settings: Settings | None = None
) -> str:
    if row.kind == "variable":
        return row.value or ""
    return await decrypt(row.encrypted_value or "", row.key_version or "", settings)


class OrgVariables(TenantRepository):
    """The org's secrets and variables. Every change is audited (never the value)."""

    async def list(self, kind: Kind | None = None) -> list[OrgVariable]:
        statement = self.scoped(select(OrgVariable), OrgVariable).order_by(OrgVariable.name)
        if kind is not None:
            statement = statement.where(OrgVariable.kind == kind)
        return list(await self.session.scalars(statement))

    async def get(self, variable_id: uuid.UUID) -> OrgVariable | None:
        return await self.session.scalar(
            self.scoped(select(OrgVariable), OrgVariable).where(OrgVariable.id == variable_id)
        )

    async def named(self, name: str) -> OrgVariable | None:
        """The org's value with this name, ignoring case."""
        return await self.session.scalar(
            self.scoped(select(OrgVariable), OrgVariable).where(
                func.lower(OrgVariable.name) == name.lower()
            )
        )

    async def create(
        self, *, name: str, kind: Kind, value: str, settings: Settings | None = None
    ) -> OrgVariable:
        name = check_name(name)
        value = check_value(value)
        if await self.named(name) is not None:
            raise VariableError(f"{name} already exists")
        count = await self.session.scalar(
            self.scoped(select(func.count()).select_from(OrgVariable), OrgVariable)
        )
        if (count or 0) >= MAX_ORG_VALUES:
            raise VariableError(f"An org can keep up to {MAX_ORG_VALUES} secrets and variables")
        row = OrgVariable(
            id=new_id(),
            tenant_id=self.context.tenant_id,
            name=name,
            kind=kind,
            created_by=self.context.user_id,
            updated_by=self.context.user_id,
        )
        await self._store(row, value, settings)
        self.session.add(row)
        await self.session.flush()
        await self.audit(
            action=f"org_{kind}.create",
            resource_type="org_variable",
            resource_id=str(row.id),
            details={"name": name},
        )
        return row

    async def update(
        self, row: OrgVariable, *, value: str, settings: Settings | None = None
    ) -> OrgVariable:
        await self._store(row, check_value(value), settings)
        row.updated_by = self.context.user_id
        row.updated_at = func.now()
        await self.session.flush()
        await self.session.refresh(row)
        await self.audit(
            action=f"org_{row.kind}.update",
            resource_type="org_variable",
            resource_id=str(row.id),
            details={"name": row.name},
        )
        return row

    async def delete(self, row: OrgVariable) -> None:
        await self.audit(
            action=f"org_{row.kind}.delete",
            resource_type="org_variable",
            resource_id=str(row.id),
            details={"name": row.name},
        )
        await self.session.delete(row)
        await self.session.flush()

    @staticmethod
    async def _store(row: OrgVariable, value: str, settings: Settings | None) -> None:
        if row.kind == "secret":
            envelope = await encrypt(value, settings)
            row.encrypted_value = envelope.ciphertext
            row.key_version = envelope.key_version
            row.value = None
        else:
            row.value = value
            row.encrypted_value = None
            row.key_version = None


async def platform_variables(session: AsyncSession) -> list[PlatformVariable]:
    return list(
        await session.scalars(select(PlatformVariable).order_by(PlatformVariable.name))
    )


async def load_tool_values(
    session: AsyncSession,
    context: TenantContext,
    *,
    settings: Settings | None = None,
) -> dict[str, str]:
    """Every value the org's own tools may read: platform (all tools) then the org's."""
    rows: list[OrgVariable | PlatformVariable] = [
        row for row in await platform_variables(session) if row.exposure == "all_tools"
    ]
    rows.extend(await OrgVariables(session, context).list())
    values: dict[str, str] = {}
    for row in rows:
        try:
            values[row.name] = await plain_value(row, settings)
        except Exception:  # an unreadable value is left out, not fatal to the run
            logger.warning("Could not decrypt %s value %s", row.kind, row.id)
            values.pop(row.name, None)
    return values


def values_named_in(source_code: str, values: Mapping[str, str] | None) -> dict[str, str]:
    """Only the values whose names appear (as a whole name) in the tool's code."""
    if not values:
        return {}
    named: dict[str, str] = {}
    for name, value in values.items():
        if name.lower() in RESERVED_NAMES:
            continue
        pattern = rf"(?<![A-Za-z0-9_-]){re.escape(name)}(?![A-Za-z0-9_-])"
        if re.search(pattern, source_code):
            named[name] = value
    return named
