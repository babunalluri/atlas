"""Secrets & Variables (admins and builders): the org's values for its Python tools.

Secret values are write-only: they are stored encrypted and never returned. Variable
values are shown. Platform values are listed by name only, with whether this org
overrides them.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.actor_labels import resolve_actor_labels
from app.auth.dependencies import require_roles
from app.core.settings import Settings, get_settings
from app.db.models import BUILD_ROLES, OrgVariable
from app.db.session import tenant_session
from app.tenancy.context import TenantContext
from app.variables import (
    MAX_VALUE_LENGTH,
    OrgVariables,
    VariableError,
    platform_variables,
)

router = APIRouter(prefix="/admin/secrets-variables", tags=["secrets-variables"])
# Commit before answering, so a tool run right after a save sees the new value.
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
BuildContext = Annotated[TenantContext, Depends(require_roles(*BUILD_ROLES))]
Kind = Literal["secret", "variable"]


class VariableOut(BaseModel):
    id: uuid.UUID
    name: str
    kind: Kind
    # Variables only: a secret's value is never sent back.
    value: str | None = None
    updated_at: datetime
    updated_by: str
    updated_by_label: str
    overrides_platform: bool = False


class PlatformValueOut(BaseModel):
    name: str
    kind: Kind
    description: str
    exposure: Literal["platform_tools", "all_tools"]
    # Whether this org's own value also replaces it for platform tools.
    org_override: bool
    overridden: bool
    override_id: uuid.UUID | None = None
    updated_at: datetime


class VariableCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    kind: Kind
    value: str = Field(min_length=1, max_length=MAX_VALUE_LENGTH)


class VariableUpdateIn(BaseModel):
    value: str = Field(min_length=1, max_length=MAX_VALUE_LENGTH)


async def _out(
    session: AsyncSession, context: TenantContext, rows: list[OrgVariable]
) -> list[VariableOut]:
    labels = await resolve_actor_labels(session, context, [row.updated_by for row in rows])
    platform_names = {row.name for row in await platform_variables(session)}
    return [
        VariableOut(
            id=row.id,
            name=row.name,
            kind=row.kind,
            value=row.value if row.kind == "variable" else None,
            updated_at=row.updated_at,
            updated_by=row.updated_by,
            updated_by_label=labels.get(row.updated_by, row.updated_by),
            overrides_platform=row.name in platform_names,
        )
        for row in rows
    ]


async def _found(repo: OrgVariables, variable_id: uuid.UUID) -> OrgVariable:
    row = await repo.get(variable_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Not found")
    return row


@router.get("", response_model=list[VariableOut])
async def list_values(
    context: BuildContext,
    session: TenantSession,
    kind: Annotated[Kind | None, Query()] = None,
) -> list[VariableOut]:
    rows = await OrgVariables(session, context).list(kind)
    return await _out(session, context, rows)


@router.get("/platform", response_model=list[PlatformValueOut])
async def list_platform_values(
    context: BuildContext, session: TenantSession
) -> list[PlatformValueOut]:
    own = {row.name: row.id for row in await OrgVariables(session, context).list()}
    return [
        PlatformValueOut(
            name=row.name,
            kind=row.kind,
            description=row.description,
            exposure=row.exposure,
            org_override=row.org_override,
            overridden=row.name in own,
            override_id=own.get(row.name),
            updated_at=row.updated_at,
        )
        for row in await platform_variables(session)
    ]


@router.post("", response_model=VariableOut, status_code=status.HTTP_201_CREATED)
async def create_value(
    body: VariableCreateIn,
    context: BuildContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> VariableOut:
    repo = OrgVariables(session, context)
    try:
        row = await repo.create(name=body.name, kind=body.kind, value=body.value, settings=settings)
    except VariableError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail="That name already exists") from exc
    return (await _out(session, context, [row]))[0]


@router.put("/{variable_id}", response_model=VariableOut)
async def update_value(
    variable_id: uuid.UUID,
    body: VariableUpdateIn,
    context: BuildContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> VariableOut:
    repo = OrgVariables(session, context)
    row = await _found(repo, variable_id)
    try:
        row = await repo.update(row, value=body.value, settings=settings)
    except VariableError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return (await _out(session, context, [row]))[0]


@router.delete("/{variable_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_value(
    variable_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> Response:
    repo = OrgVariables(session, context)
    await repo.delete(await _found(repo, variable_id))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
