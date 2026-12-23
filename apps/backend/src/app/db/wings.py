"""Wings: business roles that sit above teams and workflows."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import delete, func, or_, select

from app.db.models import (
    Department,
    Membership,
    TeamConfig,
    Wing,
    WingAssignment,
    WingMember,
    WingStatus,
    WorkflowConfig,
)
from app.db.repositories import TenantRepository
from app.tenancy.ids import new_id, validate_slug

MAX_WING_MEMBERS = 50
MAX_WING_KPIS = 20


@dataclass(frozen=True)
class WingTarget:
    """One team or workflow a wing runs, in display order."""

    target_type: str  # team | workflow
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
            self.scoped(select(Department), Department).where(
                Department.id == department_id
            )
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
            self.scoped(select(Department.id), Department).where(
                Department.id == department_id
            )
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
        return await self.session.scalar(
            self.scoped(select(Wing), Wing).where(Wing.id == wing_id)
        )

    async def get_by_slug(self, slug: str) -> Wing | None:
        return await self.session.scalar(
            self.scoped(select(Wing), Wing).where(Wing.slug == slug)
        )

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

    # ---- members (the wing's teams and workflows) ----------------------

    async def list_members(self, wing_id: uuid.UUID) -> list[WingMemberView]:
        rows = await self.session.execute(
            select(WingMember, TeamConfig, WorkflowConfig)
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
            .where(
                WingMember.tenant_id == self.context.tenant_id,
                WingMember.wing_id == wing_id,
            )
            .order_by(WingMember.position)
        )
        views: list[WingMemberView] = []
        for member, team, workflow in rows.all():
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

    async def assignment_counts(
        self, wing_ids: Sequence[uuid.UUID]
    ) -> dict[uuid.UUID, int]:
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
            raise ValueError(f"A wing can hold at most {MAX_WING_MEMBERS} teams and workflows")
        seen: set[tuple[str, uuid.UUID]] = set()
        ordered: list[WingTarget] = []
        for target in targets:
            if target.target_type not in {"team", "workflow"}:
                raise ValueError("Wing members must be teams or workflows")
            key = (target.target_type, target.config_id)
            if key in seen:
                continue
            seen.add(key)
            ordered.append(target)
        for target in ordered:
            model = TeamConfig if target.target_type == "team" else WorkflowConfig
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
                workflow_config_id=(
                    target.config_id if target.target_type == "workflow" else None
                ),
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
                    {"type": target.target_type, "id": str(target.config_id)}
                    for target in ordered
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
        normalized = sorted({value.strip() for value in user_ids if value.strip()})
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
                (WingAssignment.wing_id == Wing.id)
                & (WingAssignment.tenant_id == Wing.tenant_id),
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
