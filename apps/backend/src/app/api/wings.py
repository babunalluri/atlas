"""Admin and end-user routes for wings (business roles above teams)."""

from __future__ import annotations

import logging
import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import require_roles, require_tenant
from app.db.models import (
    BUILD_ROLES,
    AgentConfig,
    Department,
    Role,
    ToolDefinition,
    Wing,
    WingDashboard,
    WingDashboardVersion,
    WingStatus,
)
from app.db.repositories import MembershipRepository
from app.db.session import tenant_session
from app.db.wings import (
    WingDashboardRepository,
    WingMemberView,
    WingRepository,
    WingTarget,
)
from app.tenancy.context import TenantContext
from app.tools.direct_call import DirectCallError, call_tool_function

logger = logging.getLogger(__name__)

# A tool's own failure message is what a model would see; keep it short.
MAX_TOOL_ERROR_CHARS = 2000

router = APIRouter(prefix="/admin/wings", tags=["admin-wings"])
departments_router = APIRouter(prefix="/admin/departments", tags=["admin-wings"])
access_router = APIRouter(prefix="/api/wings", tags=["wing-access"])

AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
# Builders build wings; choosing which people may use a wing stays with admins.
BuildContext = Annotated[TenantContext, Depends(require_roles(*BUILD_ROLES))]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
SLUG_PATTERN = r"^[a-z0-9]+(?:-[a-z0-9]+)*$"


# ---- schemas -------------------------------------------------------------


class KpiIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(min_length=1, max_length=1000)
    criteria: str = Field(default="", max_length=500)


class WingCreateIn(BaseModel):
    slug: str = Field(pattern=SLUG_PATTERN, max_length=100)
    name: str = Field(min_length=1, max_length=255)
    designation: str = Field(default="", max_length=2000)
    intro: str = Field(default="", max_length=4000)
    department_id: uuid.UUID | None = None
    category: str | None = Field(default=None, max_length=100)
    avatar_url: str | None = Field(default=None, max_length=1000)
    status: WingStatus = WingStatus.draft
    kpis: list[KpiIn] = Field(default_factory=list, max_length=20)

    @field_validator("avatar_url")
    @classmethod
    def https_avatar(cls, value: str | None) -> str | None:
        return _validate_avatar(value)


class WingUpdateIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    designation: str | None = Field(default=None, max_length=2000)
    intro: str | None = Field(default=None, max_length=4000)
    department_id: uuid.UUID | None = None
    clear_department: bool = False
    category: str | None = Field(default=None, max_length=100)
    avatar_url: str | None = Field(default=None, max_length=1000)
    status: WingStatus | None = None
    kpis: list[KpiIn] | None = Field(default=None, max_length=20)

    @field_validator("avatar_url")
    @classmethod
    def https_avatar(cls, value: str | None) -> str | None:
        return _validate_avatar(value)


class WingMemberIn(BaseModel):
    target_type: Literal["team", "workflow", "tool"]
    config_id: uuid.UUID


class WingMembersIn(BaseModel):
    members: list[WingMemberIn] = Field(default_factory=list, max_length=50)


class WingAssignmentsIn(BaseModel):
    user_ids: list[str] = Field(default_factory=list, max_length=1000)


class WingMemberOut(BaseModel):
    target_type: str
    config_id: uuid.UUID
    slug: str
    name: str
    description: str | None
    published: bool
    position: int


class DepartmentOut(BaseModel):
    id: uuid.UUID
    name: str


class WingOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    designation: str
    intro: str
    department: DepartmentOut | None
    category: str | None
    avatar_url: str | None
    status: str
    kpis: list[dict[str, str]]
    created_by: str
    created_at: datetime
    updated_at: datetime
    member_count: int = 0
    user_count: int = 0


class WingDetailOut(WingOut):
    members: list[WingMemberOut]
    user_ids: list[str]


class WingListOut(BaseModel):
    items: list[WingOut]
    counts: dict[str, int]


class DepartmentIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)


def _validate_avatar(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    value = value.strip()
    if not value.startswith("https://"):
        raise ValueError("Avatar URL must use https://")
    return value


def _department_out(wing: Wing, departments: dict[uuid.UUID, Department]) -> DepartmentOut | None:
    if wing.department_id is None:
        return None
    department = departments.get(wing.department_id)
    if department is None:
        return None
    return DepartmentOut(id=department.id, name=department.name)


def _member_out(member: WingMemberView) -> WingMemberOut:
    return WingMemberOut(
        target_type=member.target_type,
        config_id=member.config_id,
        slug=member.slug,
        name=member.name,
        description=member.description,
        published=member.published,
        position=member.position,
    )


def _wing_out(
    wing: Wing,
    departments: dict[uuid.UUID, Department],
    *,
    member_count: int = 0,
    user_count: int = 0,
) -> WingOut:
    return WingOut(
        id=wing.id,
        slug=wing.slug,
        name=wing.name,
        designation=wing.designation,
        intro=wing.intro,
        department=_department_out(wing, departments),
        category=wing.category,
        avatar_url=wing.avatar_url,
        status=WingStatus(wing.status).value,
        kpis=list(wing.kpis or []),
        created_by=wing.created_by,
        created_at=wing.created_at,
        updated_at=wing.updated_at,
        member_count=member_count,
        user_count=user_count,
    )


async def _departments(repo: WingRepository) -> dict[uuid.UUID, Department]:
    return {row.id: row for row in await repo.list_departments()}


async def _detail(repo: WingRepository, wing: Wing) -> WingDetailOut:
    members = await repo.list_members(wing.id)
    user_ids = await repo.assigned_user_ids(wing.id)
    base = _wing_out(
        wing,
        await _departments(repo),
        member_count=len(members),
        user_count=len(user_ids),
    )
    return WingDetailOut(
        **base.model_dump(),
        members=[_member_out(member) for member in members],
        user_ids=user_ids,
    )


async def _require_wing(repo: WingRepository, wing_id: uuid.UUID) -> Wing:
    wing = await repo.get(wing_id)
    if wing is None:
        raise HTTPException(status_code=404, detail="Wing not found")
    return wing


# ---- admin: wings --------------------------------------------------------


@router.get("", response_model=WingListOut)
async def list_wings(
    context: BuildContext,
    session: TenantSession,
    q: Annotated[str | None, Query(max_length=200)] = None,
    status: WingStatus | None = None,
    department_id: uuid.UUID | None = None,
) -> WingListOut:
    repo = WingRepository(session, context)
    wings = await repo.list_wings(q=q, status=status, department_id=department_id)
    ids = [wing.id for wing in wings]
    members = await repo.member_counts(ids)
    users = await repo.assignment_counts(ids)
    departments = await _departments(repo)
    return WingListOut(
        items=[
            _wing_out(
                wing,
                departments,
                member_count=members.get(wing.id, 0),
                user_count=users.get(wing.id, 0),
            )
            for wing in wings
        ],
        counts=await repo.status_counts(),
    )


@router.post("", response_model=WingDetailOut, status_code=201)
async def create_wing(
    body: WingCreateIn, context: BuildContext, session: TenantSession
) -> WingDetailOut:
    repo = WingRepository(session, context)
    try:
        wing = await repo.create(
            slug=body.slug,
            name=body.name,
            designation=body.designation,
            intro=body.intro,
            department_id=body.department_id,
            category=body.category,
            avatar_url=body.avatar_url,
            status=body.status,
            kpis=[kpi.model_dump() for kpi in body.kpis],
        )
    except LookupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return await _detail(repo, wing)


@router.get("/{wing_id}", response_model=WingDetailOut)
async def get_wing(
    wing_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> WingDetailOut:
    repo = WingRepository(session, context)
    return await _detail(repo, await _require_wing(repo, wing_id))


@router.patch("/{wing_id}", response_model=WingDetailOut)
async def update_wing(
    wing_id: uuid.UUID, body: WingUpdateIn, context: BuildContext, session: TenantSession
) -> WingDetailOut:
    repo = WingRepository(session, context)
    changes = body.model_dump(exclude_unset=True, exclude={"clear_department"})
    if "kpis" in changes and body.kpis is not None:
        changes["kpis"] = [kpi.model_dump() for kpi in body.kpis]
    if body.clear_department:
        changes["department_id"] = None
    elif "department_id" in changes and changes["department_id"] is None:
        # Omitting a department must not clear it; only clear_department does.
        changes.pop("department_id")
    if "avatar_url" in changes and changes["avatar_url"] is None:
        changes["avatar_url"] = None
    try:
        wing = await repo.update(wing_id, **changes)
    except LookupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if wing is None:
        raise HTTPException(status_code=404, detail="Wing not found")
    return await _detail(repo, wing)


@router.post("/{wing_id}/duplicate", response_model=WingDetailOut, status_code=201)
async def duplicate_wing(
    wing_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> WingDetailOut:
    repo = WingRepository(session, context)
    copy = await repo.duplicate(wing_id)
    if copy is None:
        raise HTTPException(status_code=404, detail="Wing not found")
    return await _detail(repo, copy)


@router.delete("/{wing_id}", status_code=204)
async def delete_wing(
    wing_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> Response:
    if not await WingRepository(session, context).delete(wing_id):
        raise HTTPException(status_code=404, detail="Wing not found")
    return Response(status_code=204)


@router.put("/{wing_id}/members", response_model=WingDetailOut)
async def set_wing_members(
    wing_id: uuid.UUID, body: WingMembersIn, context: BuildContext, session: TenantSession
) -> WingDetailOut:
    repo = WingRepository(session, context)
    wing = await _require_wing(repo, wing_id)
    try:
        await repo.set_members(
            wing_id,
            [WingTarget(member.target_type, member.config_id) for member in body.members],
        )
    except LookupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _detail(repo, wing)


@router.put("/{wing_id}/users", response_model=WingDetailOut)
async def set_wing_users(
    wing_id: uuid.UUID,
    body: WingAssignmentsIn,
    context: AdminContext,
    session: TenantSession,
) -> WingDetailOut:
    repo = WingRepository(session, context)
    wing = await _require_wing(repo, wing_id)
    try:
        await repo.set_assignments(wing_id, body.user_ids)
    except LookupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _detail(repo, wing)


# ---- admin: departments ---------------------------------------------------


@departments_router.get("", response_model=list[DepartmentOut])
async def list_departments(context: BuildContext, session: TenantSession) -> list[DepartmentOut]:
    rows = await WingRepository(session, context).list_departments()
    return [DepartmentOut(id=row.id, name=row.name) for row in rows]


@departments_router.post("", response_model=DepartmentOut, status_code=201)
async def create_department(
    body: DepartmentIn, context: BuildContext, session: TenantSession
) -> DepartmentOut:
    try:
        row = await WingRepository(session, context).ensure_department(body.name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return DepartmentOut(id=row.id, name=row.name)


@departments_router.delete("/{department_id}", status_code=204)
async def delete_department(
    department_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    if not await WingRepository(session, context).delete_department(department_id):
        raise HTTPException(status_code=404, detail="Department not found")
    return Response(status_code=204)


# ---- end users -------------------------------------------------------------


@access_router.get("/available")
async def list_available_wings(
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: TenantSession,
) -> list[dict[str, object]]:
    """Active wings the current user holds, with their runnable teams and workflows.

    Admins see every active wing. Only published members are listed, since
    drafts cannot be run from the portal.
    """
    membership = await MembershipRepository(session, context).get_by_user_id(context.user_id)
    if membership is not None and not membership.is_active:
        return []
    repo = WingRepository(session, context)
    wings = (
        await repo.list_wings(status=WingStatus.active)
        if context.can_build()
        else await repo.list_active_for_user(context.user_id)
    )
    payload: list[dict[str, object]] = []
    hidden_teams = await _hidden_team_ids(session, context)
    for wing in wings:
        members = [
            m
            for m in await repo.list_members(wing.id)
            if m.published and not (m.target_type == "team" and m.config_id in hidden_teams)
        ]
        payload.append(
            {
                "id": str(wing.id),
                "slug": wing.slug,
                "name": wing.name,
                "designation": wing.designation,
                "intro": wing.intro,
                "avatar_url": wing.avatar_url,
                "members": [
                    {
                        "type": member.target_type,
                        "slug": member.slug,
                        "name": member.name,
                        "description": member.description or "",
                    }
                    for member in members
                ],
            }
        )
    return payload


async def _hidden_team_ids(session: AsyncSession, context: TenantContext) -> set[uuid.UUID]:
    """Published teams marked hidden: runnable, but kept out of people's lists."""
    from sqlalchemy import select

    from app.db.models import TeamConfig, TeamVersion
    from app.teams.settings import parse_settings

    rows = await session.execute(
        select(TeamConfig.id, TeamVersion.settings)
        .join(
            TeamVersion,
            (TeamVersion.id == TeamConfig.published_version_id)
            & (TeamVersion.tenant_id == TeamConfig.tenant_id),
        )
        .where(TeamConfig.tenant_id == context.tenant_id)
    )
    return {team_id for team_id, raw in rows.all() if parse_settings(raw).hidden}


# ---- custom dashboards ------------------------------------------------------

DashboardIcon = Literal[
    "dashboard",
    "grid",
    "bar-chart",
    "line-chart",
    "pie-chart",
    "network",
    "trending",
    "gauge",
    "activity",
    "target",
]


class DashboardTargetIn(BaseModel):
    type: Literal["team", "workflow", "agent", "tool"]
    id: uuid.UUID


class DashboardCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    icon: DashboardIcon = "dashboard"
    html: str = Field(min_length=1)
    allowed_targets: list[DashboardTargetIn] = Field(default_factory=list, max_length=50)


class DashboardUpdateIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    icon: DashboardIcon | None = None
    html: str | None = Field(default=None, min_length=1)
    allowed_targets: list[DashboardTargetIn] | None = Field(default=None, max_length=50)


class DashboardTargetOut(BaseModel):
    type: str
    id: uuid.UUID
    slug: str
    name: str
    published: bool = True


class DashboardSummaryOut(BaseModel):
    id: uuid.UUID
    wing_id: uuid.UUID
    name: str
    icon: str
    version: int
    size_bytes: int
    position: int
    updated_by: str
    updated_at: datetime


class DashboardOut(DashboardSummaryOut):
    html: str
    allowed_targets: list[DashboardTargetOut]


class DashboardVersionOut(BaseModel):
    id: uuid.UUID
    version: int
    name: str
    icon: str
    size_bytes: int
    created_by: str
    created_at: datetime


class DashboardVersionDetailOut(DashboardVersionOut):
    html: str


class ToolCallIn(BaseModel):
    function: str = Field(min_length=1, max_length=200)
    arguments: dict[str, Any] = Field(default_factory=dict)


def _summary(row: WingDashboard) -> DashboardSummaryOut:
    return DashboardSummaryOut(
        id=row.id,
        wing_id=row.wing_id,
        name=row.name,
        icon=row.icon,
        version=row.version,
        size_bytes=row.size_bytes,
        position=row.position,
        updated_by=row.updated_by,
        updated_at=row.updated_at,
    )


async def _resolve_targets(
    session: AsyncSession, context: TenantContext, row: WingDashboard
) -> list[DashboardTargetOut]:
    """Attach slugs and names so the bridge can address targets by slug."""
    from app.db.models import TeamConfig, WorkflowConfig

    models = {
        "team": TeamConfig,
        "workflow": WorkflowConfig,
        "agent": AgentConfig,
        "tool": ToolDefinition,
    }
    resolved: list[DashboardTargetOut] = []
    for target in row.allowed_targets or []:
        model = models.get(target.get("type", ""))
        if model is None:
            continue
        config = await session.get(model, uuid.UUID(target["id"]))
        if config is None or config.tenant_id != context.tenant_id:
            continue
        if model is ToolDefinition:
            published = bool(config.active)
        else:
            published = config.published_version_id is not None
        resolved.append(
            DashboardTargetOut(
                type=target["type"],
                id=config.id,
                slug=config.slug,
                name=config.name,
                published=published,
            )
        )
    return resolved


async def _dashboard_out(
    session: AsyncSession, context: TenantContext, row: WingDashboard
) -> DashboardOut:
    return DashboardOut(
        **_summary(row).model_dump(),
        html=row.html,
        allowed_targets=await _resolve_targets(session, context, row),
    )


def _version_out(row: WingDashboardVersion) -> DashboardVersionOut:
    return DashboardVersionOut(
        id=row.id,
        version=row.version,
        name=row.name,
        icon=row.icon,
        size_bytes=row.size_bytes,
        created_by=row.created_by,
        created_at=row.created_at,
    )


async def _require_dashboard(
    repo: WingDashboardRepository, wing_id: uuid.UUID, dashboard_id: uuid.UUID
) -> WingDashboard:
    row = await repo.get(wing_id, dashboard_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Dashboard not found")
    return row


@router.get("/{wing_id}/dashboard-targets", response_model=list[DashboardTargetOut])
async def list_dashboard_target_options(
    wing_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> list[DashboardTargetOut]:
    """What a dashboard on this wing may be allowed to reach."""
    from sqlalchemy import select

    wings = WingRepository(session, context)
    await _require_wing(wings, wing_id)
    options = [
        DashboardTargetOut(
            type=member.target_type,
            id=member.config_id,
            slug=member.slug,
            name=member.name,
            published=member.published,
        )
        for member in await wings.list_members(wing_id)
    ]
    agents = await session.scalars(
        select(AgentConfig)
        .where(AgentConfig.tenant_id == context.tenant_id)
        .order_by(AgentConfig.name)
    )
    options.extend(
        DashboardTargetOut(
            type="agent",
            id=row.id,
            slug=row.slug,
            name=row.name,
            published=row.published_version_id is not None,
        )
        for row in agents.all()
    )
    return options


@router.get("/{wing_id}/dashboards", response_model=list[DashboardSummaryOut])
async def list_wing_dashboards(
    wing_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> list[DashboardSummaryOut]:
    await _require_wing(WingRepository(session, context), wing_id)
    rows = await WingDashboardRepository(session, context).list(wing_id)
    return [_summary(row) for row in rows]


@router.post("/{wing_id}/dashboards", response_model=DashboardOut, status_code=201)
async def create_wing_dashboard(
    wing_id: uuid.UUID, body: DashboardCreateIn, context: BuildContext, session: TenantSession
) -> DashboardOut:
    await _require_wing(WingRepository(session, context), wing_id)
    repo = WingDashboardRepository(session, context)
    try:
        row = await repo.create(
            wing_id,
            name=body.name,
            icon=body.icon,
            html=body.html,
            allowed_targets=[t.model_dump(mode="json") for t in body.allowed_targets],
        )
    except (LookupError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _dashboard_out(session, context, row)


@router.get("/{wing_id}/dashboards/{dashboard_id}", response_model=DashboardOut)
async def get_wing_dashboard(
    wing_id: uuid.UUID, dashboard_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> DashboardOut:
    repo = WingDashboardRepository(session, context)
    row = await _require_dashboard(repo, wing_id, dashboard_id)
    return await _dashboard_out(session, context, row)


@router.patch("/{wing_id}/dashboards/{dashboard_id}", response_model=DashboardOut)
async def update_wing_dashboard(
    wing_id: uuid.UUID,
    dashboard_id: uuid.UUID,
    body: DashboardUpdateIn,
    context: BuildContext,
    session: TenantSession,
) -> DashboardOut:
    repo = WingDashboardRepository(session, context)
    row = await _require_dashboard(repo, wing_id, dashboard_id)
    try:
        row = await repo.update(
            row,
            name=body.name,
            icon=body.icon,
            html=body.html,
            allowed_targets=(
                [t.model_dump(mode="json") for t in body.allowed_targets]
                if body.allowed_targets is not None
                else None
            ),
        )
    except (LookupError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _dashboard_out(session, context, row)


@router.delete("/{wing_id}/dashboards/{dashboard_id}", status_code=204)
async def delete_wing_dashboard(
    wing_id: uuid.UUID, dashboard_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> Response:
    repo = WingDashboardRepository(session, context)
    await repo.delete(await _require_dashboard(repo, wing_id, dashboard_id))
    return Response(status_code=204)


@router.get(
    "/{wing_id}/dashboards/{dashboard_id}/versions",
    response_model=list[DashboardVersionOut],
)
async def list_dashboard_versions(
    wing_id: uuid.UUID, dashboard_id: uuid.UUID, context: BuildContext, session: TenantSession
) -> list[DashboardVersionOut]:
    repo = WingDashboardRepository(session, context)
    await _require_dashboard(repo, wing_id, dashboard_id)
    return [_version_out(row) for row in await repo.versions(dashboard_id)]


@router.get(
    "/{wing_id}/dashboards/{dashboard_id}/versions/{version_id}",
    response_model=DashboardVersionDetailOut,
)
async def get_dashboard_version(
    wing_id: uuid.UUID,
    dashboard_id: uuid.UUID,
    version_id: uuid.UUID,
    context: BuildContext,
    session: TenantSession,
) -> DashboardVersionDetailOut:
    repo = WingDashboardRepository(session, context)
    await _require_dashboard(repo, wing_id, dashboard_id)
    version = await repo.get_version(dashboard_id, version_id)
    if version is None:
        raise HTTPException(status_code=404, detail="Version not found")
    return DashboardVersionDetailOut(**_version_out(version).model_dump(), html=version.html)


@router.post(
    "/{wing_id}/dashboards/{dashboard_id}/versions/{version_id}/restore",
    response_model=DashboardOut,
)
async def restore_dashboard_version(
    wing_id: uuid.UUID,
    dashboard_id: uuid.UUID,
    version_id: uuid.UUID,
    context: BuildContext,
    session: TenantSession,
) -> DashboardOut:
    repo = WingDashboardRepository(session, context)
    row = await _require_dashboard(repo, wing_id, dashboard_id)
    version = await repo.get_version(dashboard_id, version_id)
    if version is None:
        raise HTTPException(status_code=404, detail="Version not found")
    row = await repo.restore(row, version)
    return await _dashboard_out(session, context, row)


# ---- end users: open dashboards and call tools through the bridge ---------


async def _open_wing(session: AsyncSession, context: TenantContext, wing_id: uuid.UUID) -> Wing:
    """The wing, if this user may open it; 404 otherwise (no existence leak)."""
    membership = await MembershipRepository(session, context).get_by_user_id(context.user_id)
    if membership is not None and not membership.is_active:
        raise HTTPException(status_code=404, detail="Wing not found")
    repo = WingRepository(session, context)
    wing = await repo.get(wing_id)
    if wing is None:
        raise HTTPException(status_code=404, detail="Wing not found")
    if context.can_build():
        return wing
    if wing.status != WingStatus.active or context.user_id not in await repo.assigned_user_ids(
        wing_id
    ):
        raise HTTPException(status_code=404, detail="Wing not found")
    return wing


@access_router.get("/{wing_id}/dashboards", response_model=list[DashboardSummaryOut])
async def list_my_wing_dashboards(
    wing_id: uuid.UUID,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: TenantSession,
) -> list[DashboardSummaryOut]:
    await _open_wing(session, context, wing_id)
    rows = await WingDashboardRepository(session, context).list(wing_id)
    return [_summary(row) for row in rows]


@access_router.get("/{wing_id}/dashboards/{dashboard_id}", response_model=DashboardOut)
async def open_my_wing_dashboard(
    wing_id: uuid.UUID,
    dashboard_id: uuid.UUID,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: TenantSession,
) -> DashboardOut:
    await _open_wing(session, context, wing_id)
    repo = WingDashboardRepository(session, context)
    row = await _require_dashboard(repo, wing_id, dashboard_id)
    return await _dashboard_out(session, context, row)


@access_router.post("/{wing_id}/dashboards/{dashboard_id}/tools/{tool_id}/call")
async def call_dashboard_tool(
    wing_id: uuid.UUID,
    dashboard_id: uuid.UUID,
    tool_id: uuid.UUID,
    body: ToolCallIn,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: TenantSession,
) -> dict[str, Any]:
    """Run one tool function for a dashboard, if the dashboard allows that tool."""
    await _open_wing(session, context, wing_id)
    repo = WingDashboardRepository(session, context)
    row = await _require_dashboard(repo, wing_id, dashboard_id)
    allowed = {target["id"] for target in row.allowed_targets or [] if target.get("type") == "tool"}
    if str(tool_id) not in allowed:
        raise HTTPException(status_code=403, detail="This dashboard may not call that tool")
    result = await call_wing_tool(
        session,
        context,
        wing_id,
        str(tool_id),
        body,
        action="wing.dashboard.tool_call",
        details={"dashboard_id": str(dashboard_id)},
    )
    return {"ok": True, "result": result}


async def call_wing_tool(
    session: AsyncSession,
    context: TenantContext,
    wing_id: uuid.UUID,
    tool_ref: str,
    body: ToolCallIn,
    *,
    action: str,
    details: dict[str, Any] | None = None,
) -> Any:
    """Call a function of a tool the wing exposes, and audit the call.

    The tool must still be an active member of the wing at call time, so
    removing it from the wing cuts off dashboards and API clients at once.
    """
    repo = WingRepository(session, context)
    member = await repo.find_member(wing_id, "tool", tool_ref)
    if member is None or not member.published:
        raise HTTPException(status_code=403, detail="This wing does not expose that tool")
    tool = await session.get(ToolDefinition, member.config_id)
    if tool is None or tool.tenant_id != context.tenant_id:
        raise HTTPException(status_code=404, detail="Tool not found")
    try:
        result = await call_tool_function(session, context, tool, body.function, body.arguments)
        error: DirectCallError | None = None
    except DirectCallError as exc:
        result, error = None, exc
    except Exception as exc:  # the tool's own failure, not ours: say so, don't 500
        logger.info("Wing tool %s failed: %s", tool.id, type(exc).__name__)
        message = (str(exc) or type(exc).__name__)[:MAX_TOOL_ERROR_CHARS]
        result, error = None, DirectCallError(f"The tool failed: {message}", status_code=502)
    await repo.audit(
        action=action,
        resource_type="tool_definition",
        resource_id=str(tool.id),
        details={
            "wing_id": str(wing_id),
            "function": body.function,
            "ok": error is None,
            **(details or {}),
        },
    )
    if error is not None:
        await session.commit()  # keep the audit row even though the call failed
        raise HTTPException(status_code=error.status_code, detail=str(error))
    return result
