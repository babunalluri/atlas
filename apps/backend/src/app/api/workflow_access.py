from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.run_access import require_run_access
from app.api.public import workflow_surface
from app.auth.dependencies import require_tenant
from app.db.models import Tenant
from app.db.repositories import MembershipRepository, WorkflowRepository
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/api/workflows", tags=["workflow-access"])


@router.get("/available")
async def list_available_workflows(
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> list[dict[str, object]]:
    """List published workflows the current user may run."""
    membership = await MembershipRepository(session, context).get_by_user_id(
        context.user_id
    )
    if membership is not None and not membership.is_active:
        return []

    repo = WorkflowRepository(session, context)
    configs = (
        [config for config in await repo.list_configs() if config.published_version_id]
        if context.can_build()
        else await repo.list_available_for_user(context.user_id)
    )
    return [
        {
            "id": str(config.id),
            "name": config.name,
            "slug": config.slug,
            "description": config.description or "",
        }
        for config in configs
    ]


@router.get("/{slug}/surface")
async def get_workflow_surface_for_user(
    slug: str,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> dict[str, object]:
    """The chat page of a published flow the signed-in person may run.

    The public page only shows flows opened to the public; this one shows the
    flows a person was given (directly or through a wing), and every published
    flow to builders and admins. Anything else is not found, so it can't be
    used to learn which flows exist.
    """
    membership = await MembershipRepository(session, context).get_by_user_id(
        context.user_id
    )
    repo = WorkflowRepository(session, context)
    config = await repo.get_config_by_slug(slug)
    allowed = (
        config is not None
        and config.published_version_id is not None
        and (membership is None or membership.is_active)
        and (context.can_build() or await repo.is_assigned(config.id, context.user_id))
    )
    tenant = await session.get(Tenant, context.tenant_id)
    if not allowed or tenant is None or not tenant.is_active:
        raise HTTPException(status_code=404, detail="Published flow not found")

    async def may_run_team(team: Any) -> bool:
        try:
            await require_run_access(session, context, "team", team.id)
        except PermissionError:
            return False
        return True

    return await workflow_surface(session, context, tenant, config, may_run_team=may_run_team)
