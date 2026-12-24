"""Admin CRUD for Slack / Telegram / WhatsApp channel bindings."""

from __future__ import annotations

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import slack_people
from app.agent_runtime.run_access import require_run_access
from app.api.schemas import (
    ChannelBindingIn,
    ChannelBindingOut,
    ChannelBindingUpdateIn,
    ChannelPersonOut,
)
from app.auth.dependencies import require_roles
from app.db.models import ChannelIdentity, Role, Tenant
from app.db.repositories import (
    ChannelBindingRepository,
    TeamRepository,
    WorkflowRepository,
)
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/channels", tags=["admin-channels"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]


def _out(row) -> ChannelBindingOut:  # type: ignore[no-untyped-def]
    return ChannelBindingOut(
        id=row.id,
        provider=row.provider,
        credential_id=row.credential_id,
        target_type=row.target_type,
        target_config_id=row.target_config_id,
        external_config=dict(row.external_config or {}),
        active=bool(row.active),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


async def _validate_target(
    session: AsyncSession,
    context: TenantContext,
    *,
    target_type: str,
    target_config_id: uuid.UUID,
) -> None:
    if target_type == "team":
        config = await TeamRepository(session, context).get_config(target_config_id)
        if config is None:
            raise HTTPException(status_code=404, detail="Team not found")
        if config.published_version_id is None:
            raise HTTPException(status_code=400, detail="Team must be published")
        return
    if target_type == "workflow":
        config = await WorkflowRepository(session, context).get_config(target_config_id)
        if config is None:
            raise HTTPException(status_code=404, detail="Workflow not found")
        if config.published_version_id is None:
            raise HTTPException(status_code=400, detail="Workflow must be published")
        return
    raise HTTPException(status_code=400, detail="target_type must be team or workflow")


def _external_config(provider: str, value: dict[str, Any]) -> dict[str, Any]:
    """Who a Slack binding's people are: only the known choices, and only for Slack."""
    if "people" not in value:
        return value
    people = value.get("people")
    if provider != "slack":
        raise HTTPException(status_code=400, detail="Only Slack can match people to members")
    if people not in slack_people.PEOPLE_MODES:
        raise HTTPException(status_code=400, detail="people must be guests, match or members")
    return value


@router.get("", response_model=list[ChannelBindingOut])
async def list_bindings(
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> list[ChannelBindingOut]:
    rows = await ChannelBindingRepository(session, context).list()
    return [_out(row) for row in rows]


@router.post("", response_model=ChannelBindingOut, status_code=201)
async def create_binding(
    body: ChannelBindingIn,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> ChannelBindingOut:
    await _validate_target(
        session,
        context,
        target_type=body.target_type,
        target_config_id=body.target_config_id,
    )
    try:
        row = await ChannelBindingRepository(session, context).create(
            provider=body.provider,
            credential_id=body.credential_id,
            target_type=body.target_type,
            target_config_id=body.target_config_id,
            external_config=_external_config(body.provider, body.external_config),
            active=body.active,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return _out(row)


@router.patch("/{binding_id}", response_model=ChannelBindingOut)
async def update_binding(
    binding_id: uuid.UUID,
    body: ChannelBindingUpdateIn,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> ChannelBindingOut:
    repo = ChannelBindingRepository(session, context)
    existing = await repo.get(binding_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="Channel binding not found")
    target_type = body.target_type or existing.target_type
    target_config_id = body.target_config_id or existing.target_config_id
    if body.target_type is not None or body.target_config_id is not None:
        await _validate_target(
            session,
            context,
            target_type=target_type,
            target_config_id=target_config_id,
        )
    try:
        row = await repo.update(
            binding_id,
            credential_id=body.credential_id,
            target_type=body.target_type,
            target_config_id=body.target_config_id,
            external_config=(
                None
                if body.external_config is None
                else _external_config(existing.provider, body.external_config)
            ),
            active=body.active,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    assert row is not None
    return _out(row)


@router.delete("/{binding_id}", status_code=204)
async def delete_binding(
    binding_id: uuid.UUID,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> Response:
    deleted = await ChannelBindingRepository(session, context).delete(binding_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Channel binding not found")
    return Response(status_code=204)


@router.get("/{binding_id}/people", response_model=list[ChannelPersonOut])
async def binding_people(
    binding_id: uuid.UUID,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> list[ChannelPersonOut]:
    """The Slack people who wrote to this binding, and who each one runs as today."""
    binding = await ChannelBindingRepository(session, context).get(binding_id)
    if binding is None:
        raise HTTPException(status_code=404, detail="Channel binding not found")
    tenant = await session.get(Tenant, context.tenant_id)
    assert tenant is not None
    rows = (
        await session.scalars(
            select(ChannelIdentity)
            .where(
                ChannelIdentity.tenant_id == context.tenant_id,
                ChannelIdentity.binding_id == binding.id,
            )
            .order_by(ChannelIdentity.last_seen_at.desc())
            .limit(200)
        )
    ).all()
    out = []
    for row in rows:
        member = (
            await slack_people.member_for_email(session, tenant, row.email) if row.email else None
        )
        status = row.problem or "not_a_member"
        if member is not None:
            try:
                await require_run_access(
                    session,
                    slack_people.member_context(tenant, member),
                    binding.target_type,  # type: ignore[arg-type]
                    binding.target_config_id,
                )
                status = "member"
            except PermissionError:
                status = "no_access"
        out.append(
            ChannelPersonOut(
                slack_user=row.external_user,
                name=row.display_name,
                email=row.email,
                status=status,
                member_name=member.name if member else None,
                checked_at=row.checked_at,
                last_seen_at=row.last_seen_at,
            )
        )
    return out
