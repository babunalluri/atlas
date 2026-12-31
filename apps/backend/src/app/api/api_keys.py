"""API keys (admins only): make, edit, extend, turn off and delete keys.

The key itself is shown once, when it's made; only its hash is stored. A key can never
carry more than its subject holds, and keys can't manage keys (see the auth middleware).
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import (
    ApiKeyCreatedOut,
    ApiKeyCreateIn,
    ApiKeyExtendIn,
    ApiKeyOut,
    ApiKeySubjectOut,
    ApiKeyUpdateIn,
)
from app.api_keys.service import ApiKeys, ServiceAccounts, Subject, handle_for, key_status
from app.auth.api_keys import MCP_SCOPES, SUBJECT_SERVICE_ACCOUNT
from app.auth.dependencies import require_roles
from app.db.models import ApiKey, Role
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/api-keys", tags=["api-keys"])
# Commit before the response goes out: a key is often used the moment it is made,
# and a failed commit must not look like success.
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]


def key_out(key: ApiKey, subject: Subject, now: datetime | None = None) -> ApiKeyOut:
    return ApiKeyOut(
        id=key.id,
        description=key.description,
        key_prefix=key.key_prefix,
        subject_type=key.subject_type,
        subject_id=key.subject_id,
        acts_as=subject.name,
        acts_as_detail=subject.detail,
        subject_found=subject.found,
        role=key.role.value if isinstance(key.role, Role) else str(key.role),
        allowed_roles=[role.value for role in subject.allowed_roles],
        read_only=key.read_only,
        mcp=any(scope in MCP_SCOPES for scope in key.scopes or []),
        expires_at=key.expires_at,
        status=key_status(key, now),
        last_used_at=key.last_used_at,
        created_by=key.created_by,
        created_at=key.created_at,
    )


async def _key(session: AsyncSession, context: TenantContext, key_id: uuid.UUID) -> ApiKey:
    key = await ApiKeys(session, context).get(key_id)
    if key is None:
        raise HTTPException(status_code=404, detail="API key not found")
    return key


async def _out(session: AsyncSession, context: TenantContext, key: ApiKey) -> ApiKeyOut:
    return key_out(key, await ApiKeys(session, context).subject_for_key(key))


@router.get("", response_model=list[ApiKeyOut])
async def list_api_keys(context: AdminContext, session: TenantSession) -> list[ApiKeyOut]:
    repo = ApiKeys(session, context)
    keys = await repo.list()
    subjects = await repo.subjects(keys)
    now = datetime.now(UTC)
    out = []
    for key in keys:
        subject = subjects.get((key.subject_type, key.subject_id))
        if subject is None:
            subject = await repo.subject_for_key(key)
        out.append(key_out(key, subject, now))
    return out


@router.get("/subjects", response_model=list[ApiKeySubjectOut])
async def key_subjects(context: AdminContext, session: TenantSession) -> list[ApiKeySubjectOut]:
    """Who a new key can act as: you, or a service account (with the roles each allows)."""
    out: list[ApiKeySubjectOut] = []
    me = await ApiKeys(session, context).me()
    if me is not None:
        out.append(
            ApiKeySubjectOut(
                kind="personal",
                id=me.id,
                name=me.name,
                allowed_roles=[role.value for role in me.allowed_roles],
            )
        )
    for account in await ServiceAccounts(session, context).list():
        subject = Subject(
            kind="service_account",
            id=str(account.id),
            name=account.name,
            detail=handle_for(account.name),
            role=account.role,
            is_active=account.is_active,
        )
        out.append(
            ApiKeySubjectOut(
                kind="service_account",
                id=subject.id,
                name=subject.name,
                allowed_roles=[role.value for role in subject.allowed_roles],
                is_active=account.is_active,
            )
        )
    return out


@router.post("", response_model=ApiKeyCreatedOut, status_code=status.HTTP_201_CREATED)
async def create_api_key(
    payload: ApiKeyCreateIn, context: AdminContext, session: TenantSession
) -> ApiKeyCreatedOut:
    repo = ApiKeys(session, context)
    if payload.kind == "personal":
        subject = await repo.me()
        if subject is None:
            raise HTTPException(
                status_code=409,
                detail="Only members of this workspace can have a personal key here",
            )
    else:
        account = await ServiceAccounts(session, context).get(payload.service_account_id)  # type: ignore[arg-type]
        if account is None:
            raise HTTPException(status_code=404, detail="Service account not found")
        if not account.is_active:
            raise HTTPException(status_code=409, detail="Turn this service account on first")
        subject = Subject(
            kind="service_account",
            id=str(account.id),
            name=account.name,
            detail=handle_for(account.name),
            role=account.role,
            is_active=True,
        )
    try:
        key, token = await repo.create(
            subject=subject,
            description=payload.description,
            role=Role(payload.role),
            read_only=payload.read_only,
            mcp=payload.mcp,
            expires_in_days=payload.expires_in_days,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    return ApiKeyCreatedOut(**key_out(key, subject).model_dump(), key=token)


@router.patch("/{key_id}", response_model=ApiKeyOut)
async def update_api_key(
    key_id: uuid.UUID, payload: ApiKeyUpdateIn, context: AdminContext, session: TenantSession
) -> ApiKeyOut:
    key = await _key(session, context, key_id)
    changes: dict[str, object] = {}
    for field in ("description", "read_only", "mcp", "is_active"):
        value = getattr(payload, field)
        if value is not None:
            changes[field] = value.strip() if isinstance(value, str) else value
    if payload.role is not None:
        changes["role"] = Role(payload.role)
    if "expires_at" in payload.model_fields_set:
        changes["expires_at"] = payload.expires_at
    if changes.get("is_active") and key.subject_type == SUBJECT_SERVICE_ACCOUNT:
        subject = await ApiKeys(session, context).subject_for_key(key)
        if not subject.found:
            raise HTTPException(status_code=409, detail="This key's service account is gone")
    try:
        await ApiKeys(session, context).update(key, changes=changes)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    return await _out(session, context, key)


@router.post("/{key_id}/extend", response_model=ApiKeyOut)
async def extend_api_key(
    key_id: uuid.UUID, payload: ApiKeyExtendIn, context: AdminContext, session: TenantSession
) -> ApiKeyOut:
    key = await _key(session, context, key_id)
    try:
        await ApiKeys(session, context).extend(key, payload.days)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return await _out(session, context, key)


@router.post("/{key_id}/revoke", response_model=ApiKeyOut)
async def revoke_api_key(
    key_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> ApiKeyOut:
    """Turn the key off (it can be turned back on from Edit)."""
    key = await _key(session, context, key_id)
    await ApiKeys(session, context).update(key, changes={"is_active": False})
    return await _out(session, context, key)


@router.delete("/{key_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_api_key(key_id: uuid.UUID, context: AdminContext, session: TenantSession) -> None:
    key = await _key(session, context, key_id)
    await ApiKeys(session, context).remove(key)
