"""Platform Secrets (platform admins only): secrets and variables shared by every org.

Secret values are write-only: stored encrypted, never sent back, and left unchanged when an
edit sends no value. Variable values are shown.
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.platform import PlatformContext
from app.core.settings import Settings, get_settings
from app.db import session as db_session
from app.db.models import PlatformVariable
from app.variables import MAX_VALUE_LENGTH, VariableError
from app.variables.platform import (
    MAX_DESCRIPTION,
    MAX_TOOLS,
    PlatformValues,
    admin_labels,
    orgs_with_own_value,
    platform_tools,
)

router = APIRouter(prefix="/admin/platform/secrets", tags=["platform-secrets"])
Kind = Literal["secret", "variable"]
Exposure = Literal["platform_tools", "all_tools"]


async def platform_secrets_session() -> AsyncIterator[AsyncSession]:
    """Committed before the answer, so a tool run right after a save sees the new value."""
    async with db_session.SessionFactory() as session, session.begin():
        yield session


Session = Annotated[AsyncSession, Depends(platform_secrets_session, scope="function")]
AppSettings = Annotated[Settings, Depends(get_settings)]


class PlatformToolOut(BaseModel):
    key: str
    label: str


class PlatformValueOut(BaseModel):
    id: uuid.UUID
    name: str
    kind: Kind
    # Variables only: a secret's value is never sent back.
    value: str | None = None
    description: str
    exposure: Exposure
    tools: list[str]
    org_override: bool
    orgs_with_own_value: int
    updated_at: datetime
    updated_by: str
    updated_by_label: str


class PlatformValueCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    kind: Kind
    value: str = Field(min_length=1, max_length=MAX_VALUE_LENGTH)
    description: str = Field(default="", max_length=MAX_DESCRIPTION)
    exposure: Exposure = "platform_tools"
    tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    org_override: bool = False


class PlatformValueUpdateIn(BaseModel):
    # None keeps the current value.
    value: str | None = Field(default=None, min_length=1, max_length=MAX_VALUE_LENGTH)
    description: str = Field(default="", max_length=MAX_DESCRIPTION)
    exposure: Exposure = "platform_tools"
    tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    org_override: bool = False


async def _out(session: AsyncSession, rows: list[PlatformVariable]) -> list[PlatformValueOut]:
    labels = await admin_labels(session, [row.updated_by for row in rows])
    owned = await orgs_with_own_value(session)
    return [
        PlatformValueOut(
            id=row.id,
            name=row.name,
            kind=row.kind,
            value=row.value if row.kind == "variable" else None,
            description=row.description,
            exposure=row.exposure,
            tools=list(row.tools or []),
            org_override=row.org_override,
            orgs_with_own_value=owned.get(row.name, 0),
            updated_at=row.updated_at,
            updated_by=row.updated_by,
            updated_by_label=labels.get(row.updated_by, row.updated_by),
        )
        for row in rows
    ]


async def _found(repo: PlatformValues, value_id: uuid.UUID) -> PlatformVariable:
    row = await repo.get(value_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Not found")
    return row


@router.get("/tools", response_model=list[PlatformToolOut])
async def list_platform_tools(context: PlatformContext) -> list[PlatformToolOut]:
    del context
    return [PlatformToolOut(key=key, label=label) for key, label in platform_tools().items()]


@router.get("", response_model=list[PlatformValueOut])
async def list_platform_values(
    context: PlatformContext,
    session: Session,
    kind: Annotated[Kind | None, Query()] = None,
) -> list[PlatformValueOut]:
    return await _out(session, await PlatformValues(session, context).list(kind))


@router.post("", response_model=PlatformValueOut, status_code=status.HTTP_201_CREATED)
async def create_platform_value(
    body: PlatformValueCreateIn, context: PlatformContext, session: Session, settings: AppSettings
) -> PlatformValueOut:
    repo = PlatformValues(session, context)
    try:
        row = await repo.create(
            name=body.name,
            kind=body.kind,
            value=body.value,
            description=body.description,
            exposure=body.exposure,
            tools=body.tools,
            org_override=body.org_override,
            settings=settings,
        )
    except VariableError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail="That name already exists") from exc
    return (await _out(session, [row]))[0]


@router.put("/{value_id}", response_model=PlatformValueOut)
async def update_platform_value(
    value_id: uuid.UUID,
    body: PlatformValueUpdateIn,
    context: PlatformContext,
    session: Session,
    settings: AppSettings,
) -> PlatformValueOut:
    repo = PlatformValues(session, context)
    row = await _found(repo, value_id)
    try:
        row = await repo.update(
            row,
            value=body.value,
            description=body.description,
            exposure=body.exposure,
            tools=body.tools,
            org_override=body.org_override,
            settings=settings,
        )
    except VariableError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return (await _out(session, [row]))[0]


@router.delete("/{value_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_platform_value(
    value_id: uuid.UUID, context: PlatformContext, session: Session
) -> Response:
    repo = PlatformValues(session, context)
    await repo.delete(await _found(repo, value_id))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
