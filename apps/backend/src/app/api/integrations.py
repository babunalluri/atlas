"""Integrations: connected apps (Gmail, Outlook, LinkedIn).

* ``/admin/integrations`` — admins turn apps on for the workspace, set where a
  connect flow may return to, add scoped connections and see (and revoke)
  who connected what. Tokens are never shown.
* ``/api/me/integrations`` — each person connects and disconnects their own.
* ``/api/integrations/start`` and ``/callback`` — the browser's leg of the
  OAuth flow (public: the provider's redirect carries no Atlas sign-in).
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import require_roles
from app.auth.session_api import _secure
from app.core.logging import get_logger
from app.core.settings import get_settings
from app.db import session as db_session
from app.db.models import (
    MEMBER_ROLES,
    IntegrationConnection,
    IntegrationInstance,
    Membership,
    Role,
)
from app.db.session import tenant_session
from app.integrations import service
from app.integrations.catalog import CATALOG, CATEGORIES, IntegrationSpec, get_spec, shared_client
from app.integrations.service import IntegrationError, IntegrationRepository
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

admin_router = APIRouter(prefix="/admin/integrations", tags=["admin-integrations"])
me_router = APIRouter(prefix="/api/me/integrations", tags=["user-integrations"])
flow_router = APIRouter(prefix="/api/integrations", tags=["integrations-oauth"])

AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
MeContext = Annotated[TenantContext, Depends(require_roles(*MEMBER_ROLES))]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]

BROWSER_COOKIE = "atlas_int"
# Reasons a connect flow can end with; anything else is reported as "failed".
REASONS = {
    "expired",
    "browser",
    "denied",
    "not_member",
    "disabled",
    "exchange",
    "invalid_grant",
    "unreachable",
    "identity",
}
COOKIE_PATH = "/api/integrations"


class EnabledIn(BaseModel):
    enabled: bool


class OriginsIn(BaseModel):
    origins: list[str] = Field(default_factory=list, max_length=service.MAX_ORIGINS)


class InstanceIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    scopes: list[str] = Field(default_factory=list, max_length=30)
    client_id: str = Field(default="", max_length=255)
    # Blank keeps the saved secret (when the client id is unchanged).
    client_secret: str | None = Field(default=None, max_length=2000)


class ConnectIn(BaseModel):
    instance_id: str | None = Field(default=None, max_length=36)
    return_to: str | None = Field(default=None, max_length=2000)


class ConnectionOut(BaseModel):
    id: uuid.UUID
    integration_key: str
    instance_id: str
    instance_name: str
    account_label: str
    scopes: list[str]
    status: str
    created_at: datetime
    last_used_at: datetime | None
    user_id: str | None = None
    user_name: str | None = None
    user_email: str | None = None


def _spec_or_404(key: str) -> IntegrationSpec:
    spec = get_spec(key)
    if spec is None:
        raise HTTPException(status_code=404, detail="Integration not found")
    return spec


def _spec_out(spec: IntegrationSpec) -> dict[str, Any]:
    return {
        "key": spec.key,
        "name": spec.name,
        "provider": spec.provider,
        "category": spec.category,
        "description": spec.description,
        "required_scopes": list(spec.required_scopes),
        "default_scopes": list(spec.default_scopes),
        "scope_options": [{"scope": scope, "label": label} for scope, label in spec.scope_options],
        "presets": [{"name": name, "scopes": list(scopes)} for name, scopes in spec.presets],
        "tools": [
            {"name": tool.name, "description": tool.description, "approval": tool.approval}
            for tool in spec.tools
        ],
    }


def _instance_out(row: IntegrationInstance, connections: int) -> dict[str, Any]:
    return {
        "id": str(row.id),
        "name": row.name,
        "scopes": list(row.scopes),
        "client_id": row.client_id,
        "has_secret": bool(row.client_secret_encrypted),
        "connections": connections,
        "updated_at": row.updated_at,
    }


def _connection_out(
    row: IntegrationConnection,
    names: dict[str, str],
    members: dict[str, Membership] | None = None,
) -> ConnectionOut:
    member = (members or {}).get(row.user_id)
    return ConnectionOut(
        id=row.id,
        integration_key=row.integration_key,
        instance_id=row.instance_id,
        instance_name=names.get(row.instance_id, "Default") if row.instance_id else "Default",
        account_label=row.account_label,
        scopes=list(row.scopes),
        status=row.status,
        created_at=row.created_at,
        last_used_at=row.last_used_at,
        user_id=row.user_id if members is not None else None,
        user_name=(member.display_name or None) if member else None,
        user_email=member.email if member else None,
    )


# ---- admin ----------------------------------------------------------------------------------


async def _admin_state(session: AsyncSession, context: TenantContext) -> dict[str, Any]:
    repo = IntegrationRepository(session, context.tenant_id)
    settings = get_settings()
    enabled = set(await repo.enabled_keys())
    instances = await repo.instances()
    connections = await repo.connections()
    per_instance: dict[str, int] = {}
    per_key: dict[str, int] = {}
    for row in connections:
        per_key[row.integration_key] = per_key.get(row.integration_key, 0) + 1
        if row.instance_id:
            per_instance[row.instance_id] = per_instance.get(row.instance_id, 0) + 1
    items = []
    for spec in CATALOG:
        items.append(
            {
                **_spec_out(spec),
                "enabled": spec.key in enabled,
                "shared_app": shared_client(spec, settings) is not None,
                "connections": per_key.get(spec.key, 0),
                "instances": [
                    _instance_out(row, per_instance.get(str(row.id), 0))
                    for row in instances
                    if row.integration_key == spec.key
                ],
            }
        )
    return {
        "items": items,
        "categories": list(CATEGORIES),
        "redirect_origins": await repo.redirect_origins(),
        "callback_url": service.callback_url(settings),
        "app_origin": settings.app_public_url.rstrip("/"),
    }


@admin_router.get("")
async def admin_integrations(context: AdminContext, session: TenantSession) -> dict[str, Any]:
    return await _admin_state(session, context)


@admin_router.put("/settings/redirect-origins")
async def save_origins(
    body: OriginsIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    try:
        await IntegrationRepository(session, context.tenant_id).set_origins(
            body.origins, context.user_id
        )
    except IntegrationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return await _admin_state(session, context)


@admin_router.put("/{key}")
async def set_enabled(
    key: str, body: EnabledIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    spec = _spec_or_404(key)
    try:
        await IntegrationRepository(session, context.tenant_id).set_enabled(
            spec, body.enabled, context.user_id
        )
    except IntegrationError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return await _admin_state(session, context)


@admin_router.post("/{key}/instances", status_code=201)
async def create_instance(
    key: str, body: InstanceIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    spec = _spec_or_404(key)
    try:
        await IntegrationRepository(session, context.tenant_id).save_instance(
            spec,
            actor=context.user_id,
            name=body.name,
            scopes=body.scopes,
            client_id=body.client_id,
            client_secret=body.client_secret,
        )
    except IntegrationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return await _admin_state(session, context)


async def _instance_or_404(
    repo: IntegrationRepository, instance_id: uuid.UUID
) -> IntegrationInstance:
    row = await repo.instance(instance_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Connection not found")
    return row


@admin_router.patch("/instances/{instance_id}")
async def update_instance(
    instance_id: uuid.UUID, body: InstanceIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    repo = IntegrationRepository(session, context.tenant_id)
    row = await _instance_or_404(repo, instance_id)
    spec = _spec_or_404(row.integration_key)
    try:
        await repo.save_instance(
            spec,
            actor=context.user_id,
            name=body.name,
            scopes=body.scopes,
            client_id=body.client_id,
            client_secret=body.client_secret,
            row=row,
        )
    except IntegrationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return await _admin_state(session, context)


@admin_router.delete("/instances/{instance_id}")
async def delete_instance(
    instance_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    repo = IntegrationRepository(session, context.tenant_id)
    row = await _instance_or_404(repo, instance_id)
    removed = await repo.delete_instance(row, context.user_id)
    return {"disconnected": removed, **await _admin_state(session, context)}


@admin_router.get("/connections")
async def admin_connections(
    context: AdminContext,
    session: TenantSession,
    key: Annotated[str | None, Query(max_length=32)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 100,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> dict[str, Any]:
    repo = IntegrationRepository(session, context.tenant_id)
    rows = await repo.connections(key=key or None)
    page = rows[offset : offset + limit]
    names = {str(row.id): row.name for row in await repo.instances()}
    user_ids = {row.user_id for row in page}
    members = {
        member.user_id: member
        for member in (
            await session.scalars(
                select(Membership).where(
                    Membership.tenant_id == context.tenant_id, Membership.user_id.in_(user_ids)
                )
            )
        ).all()
    } if user_ids else {}
    return {
        "items": [_connection_out(row, names, members).model_dump() for row in page],
        "total": len(rows),
    }


@admin_router.delete("/connections/{connection_id}", status_code=204)
async def admin_disconnect(
    connection_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = IntegrationRepository(session, context.tenant_id)
    row = await repo.connection(connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Connection not found")
    await repo.disconnect(row, actor=context.user_id, reason="revoked by an admin")
    return Response(status_code=204)


# ---- people ---------------------------------------------------------------------------------


@me_router.get("")
async def my_integrations(context: MeContext, session: TenantSession) -> dict[str, Any]:
    repo = IntegrationRepository(session, context.tenant_id)
    settings = get_settings()
    enabled = set(await repo.enabled_keys())
    instances = await repo.instances()
    names = {str(row.id): row.name for row in instances}
    mine = await repo.connections(user_id=context.user_id)
    items = []
    for spec in CATALOG:
        if spec.key not in enabled:
            continue
        shared = shared_client(spec, settings) is not None
        options = [
            {
                "instance_id": "",
                "name": "Default",
                "scopes": service.clean_scopes(spec, None),
                "ready": shared,
            }
        ] + [
            {
                "instance_id": str(row.id),
                "name": row.name,
                "scopes": list(row.scopes),
                "ready": bool(row.client_id and row.client_secret_encrypted) or shared,
            }
            for row in instances
            if row.integration_key == spec.key
        ]
        items.append(
            {
                "key": spec.key,
                "name": spec.name,
                "provider": spec.provider,
                "category": spec.category,
                "description": spec.description,
                "tools": _spec_out(spec)["tools"],
                "options": options,
                "connections": [
                    _connection_out(row, names).model_dump()
                    for row in mine
                    if row.integration_key == spec.key
                ],
            }
        )
    return {"items": items}


@me_router.post("/{key}/connect")
async def connect(
    key: str, body: ConnectIn, context: MeContext, session: TenantSession, response: Response
) -> dict[str, str]:
    spec = _spec_or_404(key)
    try:
        started = await service.begin_flow(
            session,
            tenant_id=context.tenant_id,
            user_id=context.user_id,
            spec=spec,
            instance_id=body.instance_id or None,
            return_to=body.return_to,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="Connection not found") from exc
    except IntegrationError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    # The start link only opens in this browser (see integrations.service).
    response.set_cookie(
        BROWSER_COOKIE,
        started.browser,
        max_age=int(service.FLOW_TTL.total_seconds()),
        path=COOKIE_PATH,
        httponly=True,
        secure=_secure(get_settings()),
        samesite="lax",
    )
    return {"url": started.url}


@me_router.delete("/connections/{connection_id}", status_code=204)
async def disconnect(
    connection_id: uuid.UUID, context: MeContext, session: TenantSession
) -> Response:
    repo = IntegrationRepository(session, context.tenant_id)
    row = await repo.connection(connection_id)
    # Someone else's connection looks the same as none at all.
    if row is None or row.user_id != context.user_id:
        raise HTTPException(status_code=404, detail="Connection not found")
    await repo.disconnect(row, actor=context.user_id, reason="disconnected by its owner")
    return Response(status_code=204)


# ---- the browser's leg ---------------------------------------------------------------------


def _land(url: str, *, key: str = "", error: str | None = None) -> RedirectResponse:
    params = {"integration": key} if key else {}
    params |= (
        {"integration_status": "error", "integration_error": error}
        if error
        else {"integration_status": "connected"}
    )
    response = RedirectResponse(service.with_result(url, **params), status_code=302)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@flow_router.get("/start")
async def start(
    request: Request, flow: Annotated[str, Query(min_length=20, max_length=200)]
) -> Response:
    settings = get_settings()
    home = f"{settings.app_public_url.rstrip('/')}/"
    async with db_session.SessionFactory() as session, session.begin():
        try:
            url = await service.start_flow(session, flow, request.cookies.get(BROWSER_COOKIE))
        except IntegrationError as exc:
            reason = str(exc) if str(exc) in {"expired", "browser"} else "failed"
            return _land(home, error=reason)
    response = RedirectResponse(url, status_code=302)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@flow_router.get("/callback")
async def callback(
    request: Request,
    state: Annotated[str | None, Query(max_length=200)] = None,
    code: Annotated[str | None, Query(max_length=4000)] = None,
    error: Annotated[str | None, Query(max_length=200)] = None,
) -> Response:
    settings = get_settings()
    home = f"{settings.app_public_url.rstrip('/')}/"
    browser = request.cookies.get(BROWSER_COOKIE)
    response: Response
    if not state:
        response = _land(home, error="expired")
    else:
        response = await _finish(state, code, error, browser, home)
    response.delete_cookie(BROWSER_COOKIE, path=COOKIE_PATH)
    return response


async def _finish(
    state: str, code: str | None, error: str | None, browser: str | None, home: str
) -> Response:
    settings = get_settings()
    # Using up the flow is its own transaction: a failed exchange can't make it reusable.
    async with db_session.SessionFactory() as session, session.begin():
        try:
            flow = await service.take_flow(session, state, browser)
        except IntegrationError as exc:
            return _land(home, error=str(exc) if str(exc) in REASONS else "failed")
    target = service.flow_return(flow, settings)
    if error or not code:
        return _land(target, key=flow.integration_key, error="denied")
    try:
        async with db_session.SessionFactory() as session, session.begin():
            await service.finish_flow(session, flow, code)
    except IntegrationError as exc:
        reason = str(exc) if str(exc) in REASONS else "not_configured"
        logger.info("integration_connect_failed", integration=flow.integration_key, reason=reason)
        return _land(target, key=flow.integration_key, error=reason)
    except Exception:  # noqa: BLE001 - never show internals on a redirect
        logger.exception("integration_connect_error", integration=flow.integration_key)
        return _land(target, key=flow.integration_key, error="failed")
    return _land(target, key=flow.integration_key)
