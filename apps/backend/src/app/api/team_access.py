from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.public import team_surface
from app.auth.dependencies import require_tenant
from app.db.models import Tenant
from app.db.repositories import MembershipRepository, TeamRepository
from app.db.session import tenant_session
from app.teams.settings import parse_settings
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/api/teams", tags=["team-access"])


@router.get("/available")
async def list_available_teams(
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> list[dict[str, object]]:
    """List published teams the current user may run."""
    membership = await MembershipRepository(session, context).get_by_user_id(
        context.user_id
    )
    if membership is not None and not membership.is_active:
        return []

    repo = TeamRepository(session, context)
    configs = (
        [config for config in await repo.list_configs() if config.published_version_id]
        if context.can_build()
        else await repo.list_available_for_user(context.user_id)
    )
    rows: list[dict[str, object]] = []
    for config in configs:
        published = (
            await repo.get_version(config.published_version_id)
            if config.published_version_id
            else None
        )
        settings = parse_settings(published.settings if published else None)
        if settings.hidden:
            # Hidden teams still run (API, schedules, flows); they just
            # stay out of people's lists.
            continue
        rows.append(
            {
                "id": str(config.id),
                "name": config.name,
                "slug": config.slug,
                "description": config.description or "",
                "mode": published.mode if published else "coordinate",
                "suggestive_actions": [
                    action.model_dump()
                    for action in settings.suggestive_actions
                    if action.active
                ],
            }
        )
    return rows


@router.get("/{slug}/surface")
async def get_team_surface_for_user(
    slug: str,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> dict[str, object]:
    """The chat page of a published team the signed-in person may run.

    The public page only shows teams opened to the public; this one shows the
    teams a person was given (directly or through a wing), and every published
    team to builders and admins. Anything else is not found, so it can't be
    used to learn which teams exist.
    """
    membership = await MembershipRepository(session, context).get_by_user_id(
        context.user_id
    )
    repo = TeamRepository(session, context)
    config = await repo.get_config_by_slug(slug)
    allowed = (
        config is not None
        and config.published_version_id is not None
        and (membership is None or membership.is_active)
        and (context.can_build() or await repo.is_assigned(config.id, context.user_id))
    )
    tenant = await session.get(Tenant, context.tenant_id)
    if not allowed or tenant is None or not tenant.is_active:
        raise HTTPException(status_code=404, detail="Published team not found")
    return await team_surface(session, context, tenant, config)
