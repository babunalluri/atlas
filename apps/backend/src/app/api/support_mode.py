"""Support Mode (platform admins only): sign in as someone in an organization, for support.

Pick an organization, one of its people and where to land; say why. The answer is a
one-time link to open in a private window. See ``app.auth.support`` for the rules.
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from datetime import datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.platform import PlatformContext
from app.auth import accounts, support
from app.core.rate_limit import limiter
from app.core.settings import get_settings
from app.db import session as db_session
from app.db.models import AuthSession, AuthSupportGrant, AuthUser, Tenant
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/platform/support-mode", tags=["support-mode"])
# How far back the page lists links and sessions.
RECENT = timedelta(days=7)


async def support_session() -> AsyncIterator[AsyncSession]:
    """Committed before the answer, so a link works the moment it is shown."""
    async with db_session.SessionFactory() as session, session.begin():
        yield session


Session = Annotated[AsyncSession, Depends(support_session, scope="function")]
Target = Literal["user", "admin"]


class OrgOut(BaseModel):
    id: uuid.UUID
    name: str
    slug: str
    people: int


class PersonOut(BaseModel):
    id: uuid.UUID
    name: str
    email: str
    role: str
    admin_ui: bool


class LinkIn(BaseModel):
    org_id: uuid.UUID
    user_id: uuid.UUID
    target: Target = "user"
    reason: str = Field(min_length=1, max_length=500)


class LinkOut(BaseModel):
    id: uuid.UUID
    url: str
    expires_at: datetime


class GrantOut(BaseModel):
    id: uuid.UUID
    org_name: str
    org_slug: str
    user_email: str
    user_name: str
    target: Target
    reason: str
    by: str
    created_at: datetime
    expires_at: datetime
    status: Literal["waiting", "active", "ended", "expired", "cancelled"]
    session_ends_at: datetime | None = None


def _refuse_support(context: TenantContext) -> None:
    # Can't happen (no platform admin can be chosen), but never chain support sessions.
    if context.support_session:
        raise HTTPException(status_code=403, detail=support.REFUSED)


async def _tenant(session: AsyncSession, org_id: uuid.UUID) -> Tenant:
    tenant = await session.get(Tenant, org_id)
    if tenant is None or not tenant.is_active:
        raise HTTPException(status_code=404, detail="Organization not found")
    return tenant


@router.get("/orgs", response_model=list[OrgOut])
async def list_orgs(context: PlatformContext, session: Session) -> list[OrgOut]:
    """Active organizations, with how many of their people can be chosen."""
    _refuse_support(context)
    tenants = (
        await session.scalars(
            select(Tenant).where(Tenant.is_active.is_(True)).order_by(Tenant.name)
        )
    ).all()
    return [
        OrgOut(
            id=tenant.id,
            name=tenant.name,
            slug=tenant.slug,
            people=len(await support.people(session, tenant)),
        )
        for tenant in tenants
    ]


@router.get("/orgs/{org_id}/people", response_model=list[PersonOut])
async def list_people(
    org_id: uuid.UUID, context: PlatformContext, session: Session
) -> list[PersonOut]:
    _refuse_support(context)
    tenant = await _tenant(session, org_id)
    return [
        PersonOut(
            id=item.user.id,
            name=item.name or item.user.email,
            email=item.user.email,
            role=item.role.value,
            admin_ui=item.admin_ui,
        )
        for item in await support.people(session, tenant)
        if str(item.user.id) != context.user_id
    ]


@router.post("/links", response_model=LinkOut, status_code=201)
async def create_link(body: LinkIn, context: PlatformContext, session: Session) -> LinkOut:
    _refuse_support(context)
    await limiter.async_hit(f"support-link:{context.user_id}", limit=20, window_seconds=600)
    tenant = await _tenant(session, body.org_id)
    admin = await accounts.get_user(session, context.user_id)
    try:
        plain, grant, _person = await support.create_link(
            session,
            admin_id=context.user_id,
            admin_email=admin.email if admin else context.user_id,
            tenant=tenant,
            user_id=body.user_id,
            target=body.target,
            reason=body.reason,
        )
    except support.SupportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    base = get_settings().app_public_url.rstrip("/")
    return LinkOut(
        id=grant.id, url=f"{base}/support-sign-in#token={plain}", expires_at=grant.expires_at
    )


async def _outs(session: AsyncSession, grants: list[AuthSupportGrant]) -> list[GrantOut]:
    if not grants:
        return []
    at = accounts.now()
    ids = [grant.id for grant in grants]
    sessions = {
        row.support_grant_id: row
        for row in (
            await session.scalars(
                select(AuthSession)
                .where(AuthSession.support_grant_id.in_(ids))
                # Ending a session updates it in bulk: read it fresh.
                .execution_options(populate_existing=True)
            )
        ).all()
    }
    users = {
        row.id: row
        for row in (
            await session.scalars(
                select(AuthUser).where(AuthUser.id.in_({grant.user_id for grant in grants}))
            )
        ).all()
    }
    tenants = {
        row.id: row
        for row in (
            await session.scalars(
                select(Tenant).where(Tenant.id.in_({grant.tenant_id for grant in grants}))
            )
        ).all()
    }
    out: list[GrantOut] = []
    for grant in grants:
        user, tenant, signed_in = (
            users.get(grant.user_id),
            tenants.get(grant.tenant_id),
            sessions.get(grant.id),
        )
        out.append(
            GrantOut(
                id=grant.id,
                org_name=tenant.name if tenant else "",
                org_slug=tenant.slug if tenant else "",
                user_email=user.email if user else "",
                user_name=(user.display_name or user.email) if user else "",
                target="admin" if grant.target == "admin" else "user",
                reason=grant.reason,
                by=grant.admin_email,
                created_at=accounts.aware(grant.created_at) or grant.created_at,
                expires_at=accounts.aware(grant.expires_at) or grant.expires_at,
                status=support.status(grant, signed_in, at),
                session_ends_at=accounts.aware(signed_in.expires_at) if signed_in else None,
            )
        )
    return out


@router.get("/grants", response_model=list[GrantOut])
async def list_grants(context: PlatformContext, session: Session) -> list[GrantOut]:
    """Links made in the last week and the sessions they started, newest first."""
    _refuse_support(context)
    grants = (
        await session.scalars(
            select(AuthSupportGrant)
            .where(AuthSupportGrant.created_at >= accounts.now() - RECENT)
            .order_by(AuthSupportGrant.created_at.desc())
            .limit(200)
        )
    ).all()
    return await _outs(session, list(grants))


@router.post("/grants/{grant_id}/end", response_model=GrantOut)
async def end_grant(grant_id: uuid.UUID, context: PlatformContext, session: Session) -> GrantOut:
    """Cancel a link not used yet, or end the session it started."""
    _refuse_support(context)
    grant = await session.get(AuthSupportGrant, grant_id)
    if grant is None:
        raise HTTPException(status_code=404, detail="Not found")
    await support.end(session, grant, context.user_id)
    return (await _outs(session, [grant]))[0]
