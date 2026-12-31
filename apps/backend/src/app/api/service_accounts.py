"""Service accounts (admins only): accounts with no sign-in that act through API keys.

Made from the Users page; their keys are made on the API Keys page. Turning an account
off stops all its keys; deleting it deletes them.
"""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.api_keys import key_out
from app.api.schemas import (
    ApiKeyOut,
    ServiceAccountCreateIn,
    ServiceAccountOut,
    ServiceAccountUpdateIn,
)
from app.api.users import WingAccessOut
from app.api_keys.service import (
    ApiKeys,
    KeyStats,
    ServiceAccounts,
    Subject,
    handle_for,
    service_account_user_id,
)
from app.auth.api_keys import SUBJECT_SERVICE_ACCOUNT
from app.auth.dependencies import require_roles
from app.db.models import Role, ServiceAccount
from app.db.session import tenant_session
from app.db.wings import WingRepository
from app.tenancy.context import TenantContext
from app.users import service as people

router = APIRouter(prefix="/admin/service-accounts", tags=["service-accounts"])
# Commit before the response goes out: a key is often used the moment it is made,
# and a failed commit must not look like success.
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]


async def _out(
    session: AsyncSession,
    context: TenantContext,
    account: ServiceAccount,
    *,
    departments: dict[uuid.UUID, str] | None = None,
    stats: dict[str, KeyStats] | None = None,
) -> ServiceAccountOut:
    repo = ServiceAccounts(session, context)
    if departments is None:
        departments = await repo.department_names()
    if stats is None:
        stats = await repo.key_stats()
    own = stats.get(str(account.id), KeyStats())
    return ServiceAccountOut(
        id=account.id,
        name=account.name,
        handle=handle_for(account.name),
        role=account.role.value if isinstance(account.role, Role) else str(account.role),
        department_id=account.department_id,
        department_name=departments.get(account.department_id) if account.department_id else None,
        purpose=account.purpose or "",
        is_active=account.is_active,
        keys=own.keys,
        active_keys=own.active_keys,
        last_used_at=own.last_used_at,
        wing_ids=await WingRepository(session, context).assigned_wing_ids(
            service_account_user_id(account.id)
        ),
        created_by=account.created_by,
        created_at=account.created_at,
    )


async def _account(
    session: AsyncSession, context: TenantContext, account_id: uuid.UUID
) -> ServiceAccount:
    account = await ServiceAccounts(session, context).get(account_id)
    if account is None:
        raise HTTPException(status_code=404, detail="Service account not found")
    return account


async def _set_wings(
    session: AsyncSession,
    context: TenantContext,
    account: ServiceAccount,
    wing_ids: list[uuid.UUID],
) -> None:
    try:
        await WingRepository(session, context).set_user_wings(
            service_account_user_id(account.id), wing_ids
        )
    except LookupError as exc:
        raise HTTPException(status_code=422, detail="Wing not found") from exc


@router.get("", response_model=list[ServiceAccountOut])
async def list_service_accounts(
    context: AdminContext, session: TenantSession
) -> list[ServiceAccountOut]:
    repo = ServiceAccounts(session, context)
    departments = await repo.department_names()
    stats = await repo.key_stats()
    return [
        await _out(session, context, account, departments=departments, stats=stats)
        for account in await repo.list()
    ]


@router.get("/{account_id}", response_model=ServiceAccountOut)
async def get_service_account(
    account_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> ServiceAccountOut:
    return await _out(session, context, await _account(session, context, account_id))


@router.get("/{account_id}/keys", response_model=list[ApiKeyOut])
async def service_account_keys(
    account_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[ApiKeyOut]:
    account = await _account(session, context, account_id)
    subject = Subject(
        kind="service_account",
        id=str(account.id),
        name=account.name,
        detail=handle_for(account.name),
        role=account.role,
        is_active=account.is_active,
    )
    keys = await ApiKeys(session, context).for_subject(SUBJECT_SERVICE_ACCOUNT, str(account.id))
    return [key_out(key, subject) for key in keys]


@router.get("/{account_id}/wings", response_model=list[WingAccessOut])
async def service_account_wings(
    account_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[WingAccessOut]:
    account = await _account(session, context, account_id)
    rows = await people.wing_access(session, context, service_account_user_id(account.id))
    return [WingAccessOut.model_validate(row, from_attributes=True) for row in rows]


@router.post("", response_model=ServiceAccountOut, status_code=status.HTTP_201_CREATED)
async def create_service_account(
    payload: ServiceAccountCreateIn, context: AdminContext, session: TenantSession
) -> ServiceAccountOut:
    try:
        account = await ServiceAccounts(session, context).create(
            name=payload.name,
            role=Role(payload.role),
            department_id=payload.department_id,
            purpose=payload.purpose,
        )
    except LookupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if payload.wing_ids:
        await _set_wings(session, context, account, payload.wing_ids)
    return await _out(session, context, account)


@router.patch("/{account_id}", response_model=ServiceAccountOut)
async def update_service_account(
    account_id: uuid.UUID,
    payload: ServiceAccountUpdateIn,
    context: AdminContext,
    session: TenantSession,
) -> ServiceAccountOut:
    account = await _account(session, context, account_id)
    changes: dict[str, object] = {}
    if payload.name is not None:
        name = payload.name.strip()
        if not name:
            raise HTTPException(status_code=422, detail="Name is required")
        changes["name"] = name
    if payload.role is not None:
        changes["role"] = Role(payload.role)
    if payload.purpose is not None:
        changes["purpose"] = payload.purpose.strip()
    if payload.is_active is not None:
        changes["is_active"] = payload.is_active
    if "department_id" in payload.model_fields_set:
        changes["department_id"] = payload.department_id
    if changes:
        try:
            await ServiceAccounts(session, context).update(account, changes=changes)
        except LookupError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    if payload.wing_ids is not None:
        await _set_wings(session, context, account, payload.wing_ids)
    return await _out(session, context, account)


@router.delete("/{account_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_service_account(
    account_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> None:
    account = await _account(session, context, account_id)
    await ServiceAccounts(session, context).remove(account)
