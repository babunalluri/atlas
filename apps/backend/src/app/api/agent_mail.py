"""AgentMail (platform admins only): inboxes each organization's agents send from and
receive at.

The API key and webhook secret are encrypted and never returned; an edit without them keeps
the saved ones. Inboxes sit under the org's row-level security, so lists read one org at a
time.
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app import agentmail
from app.api.platform import PlatformContext, audit
from app.core.settings import get_settings
from app.db import session as db_session
from app.db.models import AgentMailInbox, TeamConfig, Tenant, WorkflowConfig
from app.db.session import apply_tenant_guc
from app.tenancy.ids import new_id
from app.variables import decrypt, encrypt

router = APIRouter(prefix="/admin/platform/agent-mail", tags=["agent-mail"])
TargetKind = Literal["team", "workflow"]


async def agent_mail_session() -> AsyncIterator[AsyncSession]:
    """Committed before the answer, so the webhook and tools see a save at once."""
    async with db_session.SessionFactory() as session, session.begin():
        yield session


Session = Annotated[AsyncSession, Depends(agent_mail_session, scope="function")]


class TargetOut(BaseModel):
    kind: TargetKind
    id: uuid.UUID
    name: str
    published: bool


class InboxOut(BaseModel):
    id: uuid.UUID
    org_id: uuid.UUID
    org_name: str
    org_slug: str
    inbox_id: str
    has_api_key: bool = True
    has_webhook_secret: bool
    enabled: bool
    target: TargetOut | None = None
    webhook_url: str
    tool_slug: str
    last_event_at: datetime | None = None
    last_error: str | None = None
    updated_at: datetime


class InboxCreateIn(BaseModel):
    org_id: uuid.UUID
    inbox_id: str = Field(min_length=3, max_length=320)
    api_key: str = Field(min_length=1, max_length=500)
    webhook_secret: str | None = Field(default=None, max_length=500)
    target_kind: TargetKind | None = None
    target_id: uuid.UUID | None = None
    enabled: bool = True


class InboxUpdateIn(BaseModel):
    # None keeps the saved key or secret.
    api_key: str | None = Field(default=None, min_length=1, max_length=500)
    webhook_secret: str | None = Field(default=None, min_length=1, max_length=500)
    clear_webhook_secret: bool = False
    target_kind: TargetKind | None = None
    target_id: uuid.UUID | None = None
    enabled: bool = True


class CheckOut(BaseModel):
    ok: bool
    message: str


def _bad(exc: Exception) -> HTTPException:
    return HTTPException(status_code=400, detail=str(exc))


async def _org(session: AsyncSession, org_id: uuid.UUID) -> Tenant:
    tenant = await session.get(Tenant, org_id)
    if tenant is None:
        raise HTTPException(status_code=404, detail="Organization not found")
    await apply_tenant_guc(session, tenant.id)
    return tenant


async def _inbox(session: AsyncSession, tenant: Tenant, inbox_pk: uuid.UUID) -> AgentMailInbox:
    row = await session.scalar(
        select(AgentMailInbox).where(
            AgentMailInbox.id == inbox_pk, AgentMailInbox.tenant_id == tenant.id
        )
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Not found")
    return row


async def _targets(session: AsyncSession, tenant: Tenant) -> list[TargetOut]:
    """The org's teams and flows (the GUC is already set to the org)."""
    teams = await session.scalars(
        select(TeamConfig).where(TeamConfig.tenant_id == tenant.id).order_by(TeamConfig.name)
    )
    flows = await session.scalars(
        select(WorkflowConfig)
        .where(WorkflowConfig.tenant_id == tenant.id)
        .order_by(WorkflowConfig.name)
    )
    return [
        TargetOut(
            kind="team", id=row.id, name=row.name, published=row.published_version_id is not None
        )
        for row in teams
    ] + [
        TargetOut(
            kind="workflow",
            id=row.id,
            name=row.name,
            published=row.published_version_id is not None,
        )
        for row in flows
    ]


async def _check_target(
    session: AsyncSession, tenant: Tenant, kind: str | None, target_id: uuid.UUID | None
) -> tuple[str | None, uuid.UUID | None]:
    if kind is None and target_id is None:
        return None, None
    if kind is None or target_id is None:
        raise HTTPException(status_code=400, detail="Pick both the kind and the team or flow")
    model: Any = TeamConfig if kind == "team" else WorkflowConfig
    found = await session.scalar(
        select(model.id).where(model.id == target_id, model.tenant_id == tenant.id)
    )
    if found is None:
        raise HTTPException(status_code=400, detail="That team or flow isn't in this organization")
    return kind, target_id


def _webhook_url(tenant: Tenant, row: AgentMailInbox) -> str:
    base = get_settings().api_public_url.rstrip("/")
    return f"{base}/public/webhooks/agentmail/{tenant.slug}/{row.id}"


async def _out(session: AsyncSession, tenant: Tenant, row: AgentMailInbox) -> InboxOut:
    target = None
    if row.target_kind and row.target_id:
        target = next(
            (
                item
                for item in await _targets(session, tenant)
                if item.kind == row.target_kind and item.id == row.target_id
            ),
            None,
        )
    return InboxOut(
        id=row.id,
        org_id=tenant.id,
        org_name=tenant.name,
        org_slug=tenant.slug,
        inbox_id=row.inbox_id,
        has_webhook_secret=bool(row.encrypted_webhook_secret),
        enabled=row.enabled,
        target=target,
        webhook_url=_webhook_url(tenant, row),
        tool_slug=agentmail.tool_slug(row.inbox_id),
        last_event_at=row.last_event_at,
        last_error=row.last_error,
        updated_at=row.updated_at,
    )


async def _reset_guc(session: AsyncSession) -> None:
    if session.bind and session.bind.dialect.name == "postgresql":
        await session.execute(text("SELECT set_config('app.tenant_id', '', true)"))
    session.info.pop("tenant_id", None)


@router.get("", response_model=list[InboxOut])
async def list_inboxes(context: PlatformContext, session: Session) -> list[InboxOut]:
    del context
    out: list[InboxOut] = []
    tenants = list(await session.scalars(select(Tenant).order_by(Tenant.name)))
    for tenant in tenants:
        await apply_tenant_guc(session, tenant.id)
        rows = await session.scalars(
            select(AgentMailInbox)
            .where(AgentMailInbox.tenant_id == tenant.id)
            .order_by(AgentMailInbox.inbox_id)
        )
        for row in list(rows):
            out.append(await _out(session, tenant, row))
    await _reset_guc(session)
    return out


@router.get("/targets/{org_id}", response_model=list[TargetOut])
async def list_targets(
    org_id: uuid.UUID, context: PlatformContext, session: Session
) -> list[TargetOut]:
    del context
    return await _targets(session, await _org(session, org_id))


@router.post("", response_model=InboxOut, status_code=status.HTTP_201_CREATED)
async def create_inbox(body: InboxCreateIn, context: PlatformContext, session: Session) -> InboxOut:
    tenant = await _org(session, body.org_id)
    try:
        inbox_id = agentmail.clean_inbox_id(body.inbox_id)
        api_key = agentmail.clean_api_key(body.api_key)
        secret = (
            agentmail.clean_webhook_secret(body.webhook_secret)
            if body.webhook_secret and body.webhook_secret.strip()
            else None
        )
    except agentmail.SetupError as exc:
        raise _bad(exc) from exc
    kind, target_id = await _check_target(session, tenant, body.target_kind, body.target_id)
    key = await encrypt(api_key)
    row = AgentMailInbox(
        id=new_id(),
        tenant_id=tenant.id,
        inbox_id=inbox_id,
        encrypted_api_key=key.ciphertext,
        api_key_version=key.key_version,
        enabled=body.enabled,
        target_kind=kind,
        target_id=target_id,
        created_by=context.user_id,
        updated_by=context.user_id,
    )
    if secret:
        sealed = await encrypt(secret)
        row.encrypted_webhook_secret, row.webhook_key_version = (
            sealed.ciphertext,
            sealed.key_version,
        )
    try:
        async with session.begin_nested():
            session.add(row)
            await session.flush()
    except IntegrityError as exc:
        raise HTTPException(
            status_code=409, detail="That inbox is already set up for an organization"
        ) from exc
    try:
        await agentmail.sync_tool(session, row, active=row.enabled)
    except agentmail.SetupError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    await session.flush()
    await session.refresh(row)
    await audit(
        session,
        context,
        "agentmail.create",
        tenant.id,
        {"inbox_id": inbox_id, "webhook_secret": bool(secret), "target": kind},
    )
    return await _out(session, tenant, row)


@router.put("/{org_id}/{inbox_pk}", response_model=InboxOut)
async def update_inbox(
    org_id: uuid.UUID,
    inbox_pk: uuid.UUID,
    body: InboxUpdateIn,
    context: PlatformContext,
    session: Session,
) -> InboxOut:
    tenant = await _org(session, org_id)
    row = await _inbox(session, tenant, inbox_pk)
    try:
        api_key = agentmail.clean_api_key(body.api_key) if body.api_key else None
        secret = (
            agentmail.clean_webhook_secret(body.webhook_secret) if body.webhook_secret else None
        )
    except agentmail.SetupError as exc:
        raise _bad(exc) from exc
    kind, target_id = await _check_target(session, tenant, body.target_kind, body.target_id)
    if api_key:
        key = await encrypt(api_key)
        row.encrypted_api_key, row.api_key_version = key.ciphertext, key.key_version
    if secret:
        sealed = await encrypt(secret)
        row.encrypted_webhook_secret, row.webhook_key_version = (
            sealed.ciphertext,
            sealed.key_version,
        )
    elif body.clear_webhook_secret:
        row.encrypted_webhook_secret, row.webhook_key_version = None, None
    row.target_kind, row.target_id = kind, target_id
    row.enabled = body.enabled
    row.updated_by = context.user_id
    await agentmail.sync_tool(session, row, active=row.enabled)
    await session.flush()
    await session.refresh(row)
    await audit(
        session,
        context,
        "agentmail.update",
        tenant.id,
        {
            "inbox_id": row.inbox_id,
            "api_key_replaced": bool(api_key),
            "webhook_secret": "replaced"
            if secret
            else "cleared"
            if body.clear_webhook_secret
            else "kept",
            "enabled": row.enabled,
            "target": kind,
        },
    )
    return await _out(session, tenant, row)


@router.delete("/{org_id}/{inbox_pk}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_inbox(
    org_id: uuid.UUID, inbox_pk: uuid.UUID, context: PlatformContext, session: Session
) -> Response:
    tenant = await _org(session, org_id)
    row = await _inbox(session, tenant, inbox_pk)
    # Agents keep their binding to the tool; it just has nothing to offer now.
    await agentmail.sync_tool(session, row, active=False)
    await session.delete(row)
    await audit(session, context, "agentmail.delete", tenant.id, {"inbox_id": row.inbox_id})
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{org_id}/{inbox_pk}/check", response_model=CheckOut)
async def check_inbox(
    org_id: uuid.UUID, inbox_pk: uuid.UUID, context: PlatformContext, session: Session
) -> CheckOut:
    """Ask AgentMail for the inbox with the saved key."""
    del context
    tenant = await _org(session, org_id)
    row = await _inbox(session, tenant, inbox_pk)
    client = agentmail.AgentMailClient(await decrypt(row.encrypted_api_key, row.api_key_version))
    try:
        found = await client.get_inbox(row.inbox_id)
    except agentmail.AgentMailError as exc:
        if exc.status in (401, 403):
            return CheckOut(ok=False, message="AgentMail refused the API key")
        if exc.status == 404:
            return CheckOut(ok=False, message="AgentMail has no inbox with this ID for that key")
        return CheckOut(ok=False, message=str(exc))
    state = str(found.get("status") or "active")
    return CheckOut(
        ok=state == "active",
        message=f"Found {found.get('email') or row.inbox_id} ({state})",
    )
