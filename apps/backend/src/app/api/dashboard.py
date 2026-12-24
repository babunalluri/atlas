from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import require_roles
from app.db.models import Role
from app.db.session import tenant_session
from app.metrics.dashboard import WorkspaceDashboardService
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/dashboard", tags=["dashboard"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]


@router.get("")
async def get_workspace_dashboard(
    context: AdminContext,
    session: TenantSession,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
) -> dict[str, Any]:
    return await WorkspaceDashboardService(session, context).dashboard(days=days)
