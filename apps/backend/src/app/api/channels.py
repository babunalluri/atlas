"""Admin CRUD for Slack / Telegram / WhatsApp channel bindings."""

from __future__ import annotations

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import channel_security, slack_people
from app.agent_runtime.factory import AgentFactoryService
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
    CredentialRepository,
    TeamRepository,
    WorkflowRepository,
)
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/channels", tags=["admin-channels"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]


async def _slug(session: AsyncSession, context: TenantContext) -> str:
    tenant = await session.get(Tenant, context.tenant_id)
    assert tenant is not None
    return tenant.slug


def _out(row, slug: str) -> ChannelBindingOut:  # type: ignore[no-untyped-def]
    return ChannelBindingOut(
        webhook_url=channel_security.webhook_url(row.provider, slug, row.id),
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
    """Check the settings each provider reads; anything else is kept as is."""
    if "people" in value:
        if provider != "slack":
            raise HTTPException(status_code=400, detail="Only Slack can match people to members")
        if value.get("people") not in slack_people.PEOPLE_MODES:
            raise HTTPException(status_code=400, detail="people must be guests, match or members")
    if provider == "whatsapp" and "verify_token" in value:
        token = value.get("verify_token")
        # Meta sends it back on the verification call; guessable tokens let anyone
        # confirm a subscription in its name.
        if not isinstance(token, str) or not 16 <= len(token) <= 200:
            raise HTTPException(
                status_code=400, detail="verify_token must be 16 to 200 characters"
            )
    return value


@router.get("", response_model=list[ChannelBindingOut])
async def list_bindings(
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> list[ChannelBindingOut]:
    rows = await ChannelBindingRepository(session, context).list()
    slug = await _slug(session, context)
    return [_out(row, slug) for row in rows]


@router.post("", response_model=ChannelBindingOut, status_code=201)
async def create_binding(
    body: ChannelBindingIn,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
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
    return _out(row, await _slug(session, context))


@router.patch("/{binding_id}", response_model=ChannelBindingOut)
async def update_binding(
    binding_id: uuid.UUID,
    body: ChannelBindingUpdateIn,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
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
    return _out(row, await _slug(session, context))


@router.delete("/{binding_id}", status_code=204)
async def delete_binding(
    binding_id: uuid.UUID,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> Response:
    deleted = await ChannelBindingRepository(session, context).delete(binding_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Channel binding not found")
    return Response(status_code=204)


@router.get("/{binding_id}/people", response_model=list[ChannelPersonOut])
async def binding_people(
    binding_id: uuid.UUID,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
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


@router.post("/{binding_id}/telegram-webhook")
async def connect_telegram_webhook(
    binding_id: uuid.UUID,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> dict[str, Any]:
    """Point the Telegram bot at this binding, with a secret only Atlas and Telegram know."""
    binding = await ChannelBindingRepository(session, context).get(binding_id)
    if binding is None or binding.provider != "telegram":
        raise HTTPException(status_code=404, detail="Telegram binding not found")
    credential = await CredentialRepository(session, context).get(binding.credential_id)
    if credential is None:
        raise HTTPException(status_code=400, detail="The binding's credential is missing")
    token = AgentFactoryService._decrypt(  # noqa: SLF001
        credential.encrypted_value, credential.key_version
    )
    bot_token, _ = channel_security.split_credential(token)
    url = channel_security.webhook_url("telegram", await _slug(session, context), binding.id)
    try:
        await channel_security.connect_telegram(bot_token, url, binding.id)
    except channel_security.ChannelSetupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await ChannelBindingRepository(session, context).audit(
        action="channel_binding.telegram_webhook",
        resource_type="channel_binding",
        resource_id=str(binding.id),
        details={"webhook_url": url},
    )
    return {"ok": True, "webhook_url": url}
