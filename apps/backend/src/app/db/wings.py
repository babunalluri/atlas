"""Wings: business roles that sit above teams and workflows."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import delete, func, or_, select

from app.db.models import (
    AgentConfig,
    Department,
    Membership,
    TeamConfig,
    ToolDefinition,
    Wing,
    WingAssignment,
    WingDashboard,
    WingDashboardVersion,
    WingMember,
    WingStatus,
    WorkflowConfig,
)
from app.db.repositories import TenantRepository
from app.tenancy.ids import new_id, validate_slug

MAX_WING_MEMBERS = 50
MAX_WING_KPIS = 20
WING_MEMBER_TYPES = ("team", "workflow", "tool")


@dataclass(frozen=True)
class WingTarget:
    """One team, workflow or tool a wing exposes, in display order."""

    target_type: str  # team | workflow | tool
    config_id: uuid.UUID


@dataclass(frozen=True)
class WingMemberView:
    target_type: str
    config_id: uuid.UUID
    slug: str
    name: str
    description: str | None
    published: bool
    position: int


class WingRepository(TenantRepository):
    # ---- departments -------------------------------------------------

    async def list_departments(self) -> Sequence[Department]:
        rows = await self.session.scalars(
            self.scoped(select(Department), Department).order_by(Department.name)
        )
        return rows.all()

    async def ensure_department(self, name: str) -> Department:
        clean = " ".join(name.split())
        if not clean:
            raise ValueError("Department name is required")
        if len(clean) > 120:
            raise ValueError("Department name must be 120 characters or fewer")
        existing = await self.session.scalar(
            self.scoped(select(Department), Department).where(
                func.lower(Department.name) == clean.lower()
            )
        )
        if existing is not None:
            return existing
        department = Department(id=new_id(), tenant_id=self.context.tenant_id, name=clean)
        self.session.add(department)
        await self.session.flush()
        await self.audit(
            action="department.create",
            resource_type="department",
            resource_id=str(department.id),
            details={"name": clean},
        )
        return department

    async def delete_department(self, department_id: uuid.UUID) -> bool:
        department = await self.session.scalar(
            self.scoped(select(Department), Department).where(Department.id == department_id)
        )
        if department is None:
            return False
        await self.session.delete(department)
        await self.session.flush()
        await self.audit(
            action="department.delete",
            resource_type="department",
            resource_id=str(department_id),
        )
        return True

    async def _check_department(self, department_id: uuid.UUID | None) -> None:
        if department_id is None:
            return
        found = await self.session.scalar(
            self.scoped(select(Department.id), Department).where(Department.id == department_id)
        )
        if found is None:
            raise LookupError("Department not found")

    # ---- wings -------------------------------------------------------

    async def list_wings(
        self,
        *,
        q: str | None = None,
        status: WingStatus | None = None,
        department_id: uuid.UUID | None = None,
    ) -> Sequence[Wing]:
        stmt = self.scoped(select(Wing), Wing)
        if q:
            needle = f"%{q.strip().lower()}%"
            stmt = stmt.where(
                or_(
                    func.lower(Wing.name).like(needle),
                    func.lower(Wing.designation).like(needle),
                    func.lower(func.coalesce(Wing.category, "")).like(needle),
                )
            )
        if status is not None:
            stmt = stmt.where(Wing.status == status)
        if department_id is not None:
            stmt = stmt.where(Wing.department_id == department_id)
        rows = await self.session.scalars(stmt.order_by(Wing.name))
        return rows.all()

    async def status_counts(self) -> dict[str, int]:
        rows = await self.session.execute(
            self.scoped(select(Wing.status, func.count()), Wing).group_by(Wing.status)
        )
        counts = {status.value: 0 for status in WingStatus}
        for status, count in rows.all():
            counts[WingStatus(status).value] = int(count)
        return counts

    async def get(self, wing_id: uuid.UUID) -> Wing | None:
        return await self.session.scalar(self.scoped(select(Wing), Wing).where(Wing.id == wing_id))

    async def get_by_slug(self, slug: str) -> Wing | None:
        return await self.session.scalar(self.scoped(select(Wing), Wing).where(Wing.slug == slug))

    async def _unique_slug(self, base: str) -> str:
        candidate = validate_slug(base)
        suffix = 1
        while await self.get_by_slug(candidate) is not None:
            suffix += 1
            candidate = validate_slug(f"{base[:90]}-{suffix}")
        return candidate

    async def create(
        self,
        *,
        slug: str,
        name: str,
        designation: str = "",
        intro: str = "",
        department_id: uuid.UUID | None = None,
        category: str | None = None,
        avatar_url: str | None = None,
        status: WingStatus = WingStatus.draft,
        kpis: list[dict[str, Any]] | None = None,
    ) -> Wing:
        await self._check_department(department_id)
        clean_slug = validate_slug(slug)
        if await self.get_by_slug(clean_slug) is not None:
            raise ValueError(f"A wing with slug {clean_slug} already exists")
        wing = Wing(
            id=new_id(),
            tenant_id=self.context.tenant_id,
            slug=clean_slug,
            name=name.strip(),
            designation=designation.strip(),
            intro=intro.strip(),
            department_id=department_id,
            category=(category or "").strip() or None,
            avatar_url=avatar_url or None,
            status=status,
            kpis=_clean_kpis(kpis or []),
            created_by=self.context.user_id,
        )
        self.session.add(wing)
        await self.session.flush()
        await self.audit(
            action="wing.create",
            resource_type="wing",
            resource_id=str(wing.id),
            details={"slug": wing.slug},
        )
        return wing

    async def update(self, wing_id: uuid.UUID, **changes: Any) -> Wing | None:
        wing = await self.get(wing_id)
        if wing is None:
            return None
        if "department_id" in changes:
            await self._check_department(changes["department_id"])
        for field in ("name", "designation", "intro"):
            if changes.get(field) is not None:
                setattr(wing, field, str(changes[field]).strip())
        if "department_id" in changes:
            wing.department_id = changes["department_id"]
        if "category" in changes:
            wing.category = (changes["category"] or "").strip() or None
        if "avatar_url" in changes:
            wing.avatar_url = changes["avatar_url"] or None
        if changes.get("status") is not None:
            wing.status = WingStatus(changes["status"])
        if changes.get("kpis") is not None:
            wing.kpis = _clean_kpis(changes["kpis"])
        await self.session.flush()
        await self.audit(
            action="wing.update",
            resource_type="wing",
            resource_id=str(wing.id),
            details={"fields": sorted(key for key, value in changes.items() if value is not None)},
        )
        return wing

    async def delete(self, wing_id: uuid.UUID) -> bool:
        wing = await self.get(wing_id)
        if wing is None:
            return False
        await self.session.execute(
            delete(WingMember).where(
                WingMember.tenant_id == self.context.tenant_id,
                WingMember.wing_id == wing_id,
            )
        )
        await self.session.execute(
            delete(WingAssignment).where(
                WingAssignment.tenant_id == self.context.tenant_id,
                WingAssignment.wing_id == wing_id,
            )
        )
        dashboard_ids = select(WingDashboard.id).where(
            WingDashboard.tenant_id == self.context.tenant_id,
            WingDashboard.wing_id == wing_id,
        )
        await self.session.execute(
            delete(WingDashboardVersion).where(
                WingDashboardVersion.tenant_id == self.context.tenant_id,
                WingDashboardVersion.dashboard_id.in_(dashboard_ids),
            )
        )
        await self.session.execute(
            delete(WingDashboard).where(
                WingDashboard.tenant_id == self.context.tenant_id,
                WingDashboard.wing_id == wing_id,
            )
        )
        await self.session.delete(wing)
        await self.session.flush()
        await self.audit(action="wing.delete", resource_type="wing", resource_id=str(wing_id))
        return True

    async def duplicate(self, wing_id: uuid.UUID) -> Wing | None:
        """Copy a wing's profile and members as a new draft (users are not copied)."""
        source = await self.get(wing_id)
        if source is None:
            return None
        copy = await self.create(
            slug=await self._unique_slug(f"{source.slug}-copy"),
            name=f"{source.name} (copy)"[:255],
            designation=source.designation,
            intro=source.intro,
            department_id=source.department_id,
            category=source.category,
            avatar_url=source.avatar_url,
            status=WingStatus.draft,
            kpis=list(source.kpis or []),
        )
        members = await self.list_members(source.id)
        await self.set_members(
            copy.id,
            [WingTarget(member.target_type, member.config_id) for member in members],
        )
        return copy

    # ---- members (the wing's teams, workflows and tools) ---------------

    async def list_members(self, wing_id: uuid.UUID) -> list[WingMemberView]:
        """Members in order. For tools, `published` means the tool is active."""
        rows = await self.session.execute(
            select(WingMember, TeamConfig, WorkflowConfig, ToolDefinition)
            .outerjoin(
                TeamConfig,
                (TeamConfig.id == WingMember.team_config_id)
                & (TeamConfig.tenant_id == WingMember.tenant_id),
            )
            .outerjoin(
                WorkflowConfig,
                (WorkflowConfig.id == WingMember.workflow_config_id)
                & (WorkflowConfig.tenant_id == WingMember.tenant_id),
            )
            .outerjoin(
                ToolDefinition,
                (ToolDefinition.id == WingMember.tool_definition_id)
                & (ToolDefinition.tenant_id == WingMember.tenant_id),
            )
            .where(
                WingMember.tenant_id == self.context.tenant_id,
                WingMember.wing_id == wing_id,
            )
            .order_by(WingMember.position)
        )
        views: list[WingMemberView] = []
        for member, team, workflow, tool in rows.all():
            if member.target_type == "tool":
                if tool is None:
                    continue
                views.append(
                    WingMemberView(
                        target_type="tool",
                        config_id=tool.id,
                        slug=tool.slug,
                        name=tool.name,
                        description=tool.description,
                        published=bool(tool.active),
                        position=member.position,
                    )
                )
                continue
            config = team if member.target_type == "team" else workflow
            if config is None:
                continue
            views.append(
                WingMemberView(
                    target_type=member.target_type,
                    config_id=config.id,
                    slug=config.slug,
                    name=config.name,
                    description=config.description,
                    published=config.published_version_id is not None,
                    position=member.position,
                )
            )
        return views

    async def find_member(
        self, wing_id: uuid.UUID, target_type: str, ref: str
    ) -> WingMemberView | None:
        """A member of this wing by type and id or slug."""
        for member in await self.list_members(wing_id):
            if member.target_type == target_type and ref in {str(member.config_id), member.slug}:
                return member
        return None

    async def member_counts(self, wing_ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, int]:
        if not wing_ids:
            return {}
        rows = await self.session.execute(
            select(WingMember.wing_id, func.count())
            .where(
                WingMember.tenant_id == self.context.tenant_id,
                WingMember.wing_id.in_(list(wing_ids)),
            )
            .group_by(WingMember.wing_id)
        )
        return {wing_id: int(count) for wing_id, count in rows.all()}

    async def assignment_counts(self, wing_ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, int]:
        if not wing_ids:
            return {}
        rows = await self.session.execute(
            select(WingAssignment.wing_id, func.count())
            .where(
                WingAssignment.tenant_id == self.context.tenant_id,
                WingAssignment.wing_id.in_(list(wing_ids)),
            )
            .group_by(WingAssignment.wing_id)
        )
        return {wing_id: int(count) for wing_id, count in rows.all()}

    async def set_members(self, wing_id: uuid.UUID, targets: Sequence[WingTarget]) -> None:
        if await self.get(wing_id) is None:
            raise LookupError("Wing not found")
        if len(targets) > MAX_WING_MEMBERS:
            raise ValueError(f"A wing can hold at most {MAX_WING_MEMBERS} members")
        seen: set[tuple[str, uuid.UUID]] = set()
        ordered: list[WingTarget] = []
        for target in targets:
            if target.target_type not in WING_MEMBER_TYPES:
                raise ValueError("Wing members must be teams, workflows or tools")
            key = (target.target_type, target.config_id)
            if key in seen:
                continue
            seen.add(key)
            ordered.append(target)
        for target in ordered:
            model: Any = {
                "team": TeamConfig,
                "workflow": WorkflowConfig,
                "tool": ToolDefinition,
            }[target.target_type]
            found = await self.session.scalar(
                select(model.id).where(
                    model.tenant_id == self.context.tenant_id,
                    model.id == target.config_id,
                )
            )
            if found is None:
                raise LookupError(f"{target.target_type.title()} {target.config_id} not found")
        await self.session.execute(
            delete(WingMember).where(
                WingMember.tenant_id == self.context.tenant_id,
                WingMember.wing_id == wing_id,
            )
        )
        self.session.add_all(
            WingMember(
                id=new_id(),
                tenant_id=self.context.tenant_id,
                wing_id=wing_id,
                target_type=target.target_type,
                team_config_id=target.config_id if target.target_type == "team" else None,
                workflow_config_id=(target.config_id if target.target_type == "workflow" else None),
                tool_definition_id=target.config_id if target.target_type == "tool" else None,
                position=index,
            )
            for index, target in enumerate(ordered)
        )
        await self.session.flush()
        await self.audit(
            action="wing.members.update",
            resource_type="wing",
            resource_id=str(wing_id),
            details={
                "members": [
                    {"type": target.target_type, "id": str(target.config_id)} for target in ordered
                ]
            },
        )

    # ---- user access -------------------------------------------------

    async def assigned_user_ids(self, wing_id: uuid.UUID) -> list[str]:
        rows = await self.session.scalars(
            select(WingAssignment.user_id)
            .where(
                WingAssignment.tenant_id == self.context.tenant_id,
                WingAssignment.wing_id == wing_id,
            )
            .order_by(WingAssignment.user_id)
        )
        return list(rows.all())

    async def set_assignments(self, wing_id: uuid.UUID, user_ids: Sequence[str]) -> list[str]:
        if await self.get(wing_id) is None:
            raise LookupError("Wing not found")
        # People only: service accounts ("sa:<id>") get their wings from their own page,
        # and saving the wing's people leaves those alone.
        normalized = sorted(
            {value.strip() for value in user_ids if value.strip() and not value.startswith("sa:")}
        )
        if normalized:
            known = set(
                (
                    await self.session.scalars(
                        select(Membership.user_id).where(
                            Membership.tenant_id == self.context.tenant_id,
                            Membership.user_id.in_(normalized),
                        )
                    )
                ).all()
            )
            missing = [user_id for user_id in normalized if user_id not in known]
            if missing:
                raise LookupError(f"User {missing[0]} is not a member of this workspace")
        await self.session.execute(
            delete(WingAssignment).where(
                WingAssignment.tenant_id == self.context.tenant_id,
                WingAssignment.wing_id == wing_id,
                WingAssignment.user_id.not_like("sa:%"),
            )
        )
        self.session.add_all(
            WingAssignment(
                id=new_id(),
                tenant_id=self.context.tenant_id,
                wing_id=wing_id,
                user_id=user_id,
                assigned_by=self.context.user_id,
            )
            for user_id in normalized
        )
        await self.session.flush()
        await self.audit(
            action="wing.assignments.update",
            resource_type="wing",
            resource_id=str(wing_id),
            details={"user_ids": normalized},
        )
        return normalized

    async def assigned_wing_ids(self, user_id: str) -> list[uuid.UUID]:
        rows = await self.session.scalars(
            select(WingAssignment.wing_id)
            .where(
                WingAssignment.tenant_id == self.context.tenant_id,
                WingAssignment.user_id == user_id,
            )
            .order_by(WingAssignment.wing_id)
        )
        return list(rows.all())

    async def set_user_wings(self, user_id: str, wing_ids: Sequence[uuid.UUID]) -> list[uuid.UUID]:
        """Replace one user's wing assignments (used from the user editor)."""
        normalized = sorted(set(wing_ids))
        for wing_id in normalized:
            if await self.get(wing_id) is None:
                raise LookupError(f"Wing {wing_id} not found")
        await self.session.execute(
            delete(WingAssignment).where(
                WingAssignment.tenant_id == self.context.tenant_id,
                WingAssignment.user_id == user_id,
            )
        )
        self.session.add_all(
            WingAssignment(
                id=new_id(),
                tenant_id=self.context.tenant_id,
                wing_id=wing_id,
                user_id=user_id,
                assigned_by=self.context.user_id,
            )
            for wing_id in normalized
        )
        await self.session.flush()
        await self.audit(
            action="user.wing_assignments.update",
            resource_type="membership",
            resource_id=user_id,
            details={"wing_ids": [str(value) for value in normalized]},
        )
        return normalized

    async def list_active_for_user(self, user_id: str) -> Sequence[Wing]:
        rows = await self.session.scalars(
            select(Wing)
            .join(
                WingAssignment,
                (WingAssignment.wing_id == Wing.id) & (WingAssignment.tenant_id == Wing.tenant_id),
            )
            .where(
                Wing.tenant_id == self.context.tenant_id,
                Wing.status == WingStatus.active,
                WingAssignment.user_id == user_id,
            )
            .order_by(Wing.name)
        )
        return rows.all()


def _clean_kpis(raw: Sequence[dict[str, Any]]) -> list[dict[str, str]]:
    if len(raw) > MAX_WING_KPIS:
        raise ValueError(f"A wing can hold at most {MAX_WING_KPIS} KPIs")
    cleaned: list[dict[str, str]] = []
    for item in raw:
        name = str(item.get("name") or "").strip()
        description = str(item.get("description") or "").strip()
        if not name or not description:
            raise ValueError("Each KPI needs a name and a description")
        cleaned.append(
            {
                "name": name[:120],
                "description": description[:1000],
                "criteria": str(item.get("criteria") or "").strip()[:500],
            }
        )
    return cleaned


# ---- custom dashboards -----------------------------------------------------

MAX_DASHBOARD_BYTES = 5 * 1024 * 1024
MAX_DASHBOARDS_PER_WING = 20
MAX_DASHBOARD_TARGETS = 50
DASHBOARD_TARGET_TYPES = ("team", "workflow", "agent", "tool")


class WingDashboardRepository(TenantRepository):
    async def list(self, wing_id: uuid.UUID) -> Sequence[WingDashboard]:
        rows = await self.session.scalars(
            self.scoped(select(WingDashboard), WingDashboard)
            .where(WingDashboard.wing_id == wing_id)
            .order_by(WingDashboard.position, WingDashboard.created_at)
        )
        return rows.all()

    async def get(self, wing_id: uuid.UUID, dashboard_id: uuid.UUID) -> WingDashboard | None:
        return await self.session.scalar(
            self.scoped(select(WingDashboard), WingDashboard).where(
                WingDashboard.wing_id == wing_id, WingDashboard.id == dashboard_id
            )
        )

    async def validate_targets(
        self, wing_id: uuid.UUID, raw: Sequence[dict[str, Any]]
    ) -> list[dict[str, str]]:
        """Check the bridge allowlist and return it normalized.

        Teams, workflows and tools must be members of this wing, so a
        dashboard can never reach something its users are not granted; tools
        must also be active. Agents must exist in the tenant.
        """
        if len(raw) > MAX_DASHBOARD_TARGETS:
            raise ValueError(f"A dashboard can reach at most {MAX_DASHBOARD_TARGETS} targets")
        members = await WingRepository(self.session, self.context).list_members(wing_id)
        member_ids = {(m.target_type, m.config_id) for m in members}
        seen: set[tuple[str, uuid.UUID]] = set()
        cleaned: list[dict[str, str]] = []
        for item in raw:
            kind = str(item.get("type") or "")
            if kind not in DASHBOARD_TARGET_TYPES:
                raise ValueError("Dashboard targets must be teams, workflows, agents or tools")
            try:
                target_id = uuid.UUID(str(item.get("id")))
            except ValueError as exc:
                raise ValueError("Dashboard target id must be a UUID") from exc
            if (kind, target_id) in seen:
                continue
            seen.add((kind, target_id))
            if kind in {"team", "workflow", "tool"} and (kind, target_id) not in member_ids:
                raise ValueError(f"That {kind} is not part of this wing")
            if kind == "agent":
                found = await self.session.scalar(
                    select(AgentConfig.id).where(
                        AgentConfig.tenant_id == self.context.tenant_id,
                        AgentConfig.id == target_id,
                    )
                )
                if found is None:
                    raise LookupError("Agent not found")
            elif kind == "tool":
                tool = await self.session.scalar(
                    select(ToolDefinition).where(
                        ToolDefinition.tenant_id == self.context.tenant_id,
                        ToolDefinition.id == target_id,
                    )
                )
                if tool is None or not tool.active:
                    raise LookupError("Active tool not found")
            cleaned.append({"type": kind, "id": str(target_id)})
        return cleaned

    async def _snapshot(self, dashboard: WingDashboard) -> None:
        self.session.add(
            WingDashboardVersion(
                id=new_id(),
                tenant_id=self.context.tenant_id,
                dashboard_id=dashboard.id,
                version=dashboard.version,
                name=dashboard.name,
                icon=dashboard.icon,
                html=dashboard.html,
                size_bytes=dashboard.size_bytes,
                allowed_targets=list(dashboard.allowed_targets or []),
                created_by=self.context.user_id,
            )
        )
        await self.session.flush()

    async def create(
        self,
        wing_id: uuid.UUID,
        *,
        name: str,
        html: str,
        icon: str = "dashboard",
        allowed_targets: Sequence[dict[str, Any]] = (),
    ) -> WingDashboard:
        if len(await self.list(wing_id)) >= MAX_DASHBOARDS_PER_WING:
            raise ValueError(f"A wing can have at most {MAX_DASHBOARDS_PER_WING} dashboards")
        size = _html_size(html)
        dashboard = WingDashboard(
            id=new_id(),
            tenant_id=self.context.tenant_id,
            wing_id=wing_id,
            name=name.strip(),
            icon=icon,
            position=len(await self.list(wing_id)),
            version=1,
            html=html,
            size_bytes=size,
            allowed_targets=await self.validate_targets(wing_id, allowed_targets),
            updated_by=self.context.user_id,
        )
        self.session.add(dashboard)
        await self.session.flush()
        await self._snapshot(dashboard)
        await self.audit(
            action="wing.dashboard.create",
            resource_type="wing_dashboard",
            resource_id=str(dashboard.id),
            details={"wing_id": str(wing_id), "size_bytes": size},
        )
        return dashboard

    async def update(
        self,
        dashboard: WingDashboard,
        *,
        name: str | None = None,
        html: str | None = None,
        icon: str | None = None,
        allowed_targets: Sequence[dict[str, Any]] | None = None,
    ) -> WingDashboard:
        """Apply changes and record them as the next version."""
        changed = False
        if name is not None and name.strip() != dashboard.name:
            dashboard.name = name.strip()
            changed = True
        if icon is not None and icon != dashboard.icon:
            dashboard.icon = icon
            changed = True
        if html is not None and html != dashboard.html:
            dashboard.size_bytes = _html_size(html)
            dashboard.html = html
            changed = True
        if allowed_targets is not None:
            cleaned = await self.validate_targets(dashboard.wing_id, allowed_targets)
            if cleaned != list(dashboard.allowed_targets or []):
                dashboard.allowed_targets = cleaned
                changed = True
        if not changed:
            return dashboard
        dashboard.version += 1
        dashboard.updated_by = self.context.user_id
        await self.session.flush()
        await self._snapshot(dashboard)
        await self.audit(
            action="wing.dashboard.update",
            resource_type="wing_dashboard",
            resource_id=str(dashboard.id),
            details={"version": dashboard.version},
        )
        return dashboard

    async def delete(self, dashboard: WingDashboard) -> None:
        await self.session.execute(
            delete(WingDashboardVersion).where(
                WingDashboardVersion.tenant_id == self.context.tenant_id,
                WingDashboardVersion.dashboard_id == dashboard.id,
            )
        )
        await self.session.delete(dashboard)
        await self.session.flush()
        await self.audit(
            action="wing.dashboard.delete",
            resource_type="wing_dashboard",
            resource_id=str(dashboard.id),
        )

    async def versions(self, dashboard_id: uuid.UUID) -> Sequence[WingDashboardVersion]:
        rows = await self.session.scalars(
            self.scoped(select(WingDashboardVersion), WingDashboardVersion)
            .where(WingDashboardVersion.dashboard_id == dashboard_id)
            .order_by(WingDashboardVersion.version.desc())
        )
        return rows.all()

    async def get_version(
        self, dashboard_id: uuid.UUID, version_id: uuid.UUID
    ) -> WingDashboardVersion | None:
        return await self.session.scalar(
            self.scoped(select(WingDashboardVersion), WingDashboardVersion).where(
                WingDashboardVersion.dashboard_id == dashboard_id,
                WingDashboardVersion.id == version_id,
            )
        )

    async def restore(
        self, dashboard: WingDashboard, version: WingDashboardVersion
    ) -> WingDashboard:
        """Bring an old version back as a new version; history is never rewritten.

        Targets that no longer qualify (e.g. a team removed from the wing) are
        dropped rather than failing the restore.
        """
        kept: list[dict[str, str]] = []
        for target in version.allowed_targets or []:
            try:
                kept.extend(await self.validate_targets(dashboard.wing_id, [target]))
            except (LookupError, ValueError):
                continue
        return await self.update(
            dashboard,
            name=version.name,
            icon=version.icon,
            html=version.html,
            allowed_targets=kept,
        )


def _html_size(html: str) -> int:
    if not html.strip():
        raise ValueError("Dashboard HTML is required")
    size = len(html.encode("utf-8"))
    if size > MAX_DASHBOARD_BYTES:
        raise ValueError("Dashboard HTML must be 5 MB or smaller")
    return size
