"""Workspace dashboard payload: run KPIs plus catalog counts for one tenant."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import (
    AgentConfig,
    ApprovalBinding,
    ApprovalStatus,
    TeamConfig,
    Wing,
    WingStatus,
    WorkflowConfig,
)
from app.metrics.service import MetricsService
from app.tenancy.context import TenantContext


class WorkspaceDashboardService:
    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        self.session = session
        self.context = context

    async def dashboard(self, *, days: int = 30) -> dict[str, Any]:
        metrics = await MetricsService(self.session, self.context).dashboard(days=days)
        catalog = await self._catalog_counts()
        return {
            "range_days": days,
            "fetched_at": datetime.now(UTC).isoformat(),
            "widgets": self._widgets(metrics, catalog),
            "quick_links": [
                {"label": "Wings", "href": "/admin/wings"},
                {"label": "Teams", "href": "/admin/teams"},
                {"label": "Agents", "href": "/admin/agents"},
                {"label": "Activities", "href": "/admin/traces"},
            ],
            "chat_targets": catalog["teams_detail"],
            "metrics": metrics,
            "catalog": catalog,
        }

    async def _count(self, model: Any, *, published: bool = False) -> int:
        stmt = select(func.count()).select_from(model).where(
            model.tenant_id == self.context.tenant_id
        )
        if published:
            stmt = stmt.where(model.published_version_id.is_not(None))
        return int(await self.session.scalar(stmt) or 0)

    async def _catalog_counts(self) -> dict[str, Any]:
        teams = list(
            (
                await self.session.scalars(
                    select(TeamConfig)
                    .where(TeamConfig.tenant_id == self.context.tenant_id)
                    .order_by(TeamConfig.name)
                )
            ).all()
        )
        pending_approvals = int(
            await self.session.scalar(
                select(func.count())
                .select_from(ApprovalBinding)
                .where(
                    ApprovalBinding.tenant_id == self.context.tenant_id,
                    ApprovalBinding.status == ApprovalStatus.pending,
                )
            )
            or 0
        )
        wings = int(
            await self.session.scalar(
                select(func.count()).select_from(Wing).where(
                    Wing.tenant_id == self.context.tenant_id
                )
            )
            or 0
        )
        active_wings = int(
            await self.session.scalar(
                select(func.count())
                .select_from(Wing)
                .where(
                    Wing.tenant_id == self.context.tenant_id,
                    Wing.status == WingStatus.active,
                )
            )
            or 0
        )
        return {
            "wings": wings,
            "active_wings": active_wings,
            "agents": await self._count(AgentConfig),
            "teams": len(teams),
            "workflows": await self._count(WorkflowConfig),
            "published_agents": await self._count(AgentConfig, published=True),
            "published_teams": sum(1 for row in teams if row.published_version_id),
            "published_workflows": await self._count(WorkflowConfig, published=True),
            "pending_approvals": pending_approvals,
            "teams_detail": [
                {
                    "id": str(row.id),
                    "slug": row.slug,
                    "name": row.name,
                    "published": bool(row.published_version_id),
                }
                for row in teams
            ],
        }

    def _widgets(
        self, metrics: dict[str, Any], catalog: dict[str, Any]
    ) -> list[dict[str, Any]]:
        kpis = metrics.get("kpis", {})
        return [
            {
                "id": "runs",
                "label": "Runs",
                "value": str(kpis.get("runs", 0)),
                "hint": "Total runs in range",
                "group": "ops",
            },
            {
                "id": "success_rate",
                "label": "Success rate",
                "value": f"{(kpis.get('success_rate', 0) * 100):.1f}%",
                "hint": "Successful runs / total runs",
                "group": "ops",
            },
            {
                "id": "latency_p95",
                "label": "P95 latency",
                "value": self._format_ms(kpis.get("latency_p95_ms")),
                "hint": "End-to-end run latency",
                "group": "ops",
            },
            {
                "id": "sessions",
                "label": "Chat sessions",
                "value": str(kpis.get("unique_sessions", 0)),
                "hint": "Unique sessions in range",
                "group": "ops",
            },
            {
                "id": "wings",
                "label": "Active wings",
                "value": f"{catalog['active_wings']} / {catalog['wings']}",
                "hint": "Business roles live for users",
                "group": "catalog",
            },
            {
                "id": "pending_approvals",
                "label": "Pending approvals",
                "value": str(catalog.get("pending_approvals", 0)),
                "hint": "Mutating actions awaiting a human",
                "group": "catalog",
            },
        ]

    @staticmethod
    def _format_ms(value: Any) -> str:
        if value is None:
            return "—"
        ms = int(value)
        return f"{ms} ms" if ms < 1000 else f"{ms / 1000:.2f} s"
