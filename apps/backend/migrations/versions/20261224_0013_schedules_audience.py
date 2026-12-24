"""Schedules: wing, audience, personal schedules, friendly timing and a run queue.

Revision ID: 20261224_0013
Revises: 20261224_0012
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0013"
down_revision = "20261224_0012"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "schedules", sa.Column("scope", sa.String(8), nullable=False, server_default="org")
    )
    op.add_column(
        "schedules",
        sa.Column("owner_user_id", sa.String(255), nullable=False, server_default=""),
    )
    op.add_column("schedules", sa.Column("wing_id", sa.Uuid()))
    op.add_column(
        "schedules", sa.Column("audience", sa.String(8), nullable=False, server_default="self")
    )
    op.add_column(
        "schedules",
        sa.Column("audience_user_ids", sa.JSON(), nullable=False, server_default="[]"),
    )
    op.add_column(
        "schedules", sa.Column("timing", sa.JSON(), nullable=False, server_default="{}")
    )
    # Existing rows keep their cron: an empty timing means "use cron_expression".
    op.alter_column("schedules", "cron_expression", existing_type=sa.String(255), nullable=True)
    op.drop_constraint("uq_schedule_tenant_name", "schedules", type_="unique")
    op.create_unique_constraint(
        "uq_schedule_owner_name", "schedules", ["tenant_id", "owner_user_id", "name"]
    )
    op.create_foreign_key(
        "fk_schedule_tenant_wing",
        "schedules",
        "wings",
        ["tenant_id", "wing_id"],
        ["tenant_id", "id"],
        ondelete="CASCADE",
    )
    op.create_index("ix_schedules_tenant_wing", "schedules", ["tenant_id", "wing_id"])

    op.add_column("schedule_runs", sa.Column("user_id", sa.String(255)))
    op.add_column("schedule_runs", sa.Column("activity_id", sa.Uuid()))
    op.add_column("schedule_runs", sa.Column("scheduled_for", sa.DateTime(timezone=True)))
    op.add_column(
        "schedule_runs",
        sa.Column(
            "queued_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
    )
    op.execute("UPDATE schedule_runs SET queued_at = started_at")
    op.alter_column(
        "schedule_runs",
        "started_at",
        existing_type=sa.DateTime(timezone=True),
        nullable=True,
        server_default=None,
    )
    op.alter_column(
        "schedule_runs", "status", existing_type=sa.String(32), server_default="queued"
    )
    op.create_index("ix_schedule_runs_tenant_status", "schedule_runs", ["tenant_id", "status"])


def downgrade() -> None:
    op.drop_index("ix_schedule_runs_tenant_status", table_name="schedule_runs")
    op.execute("DELETE FROM schedule_runs WHERE started_at IS NULL")
    op.alter_column(
        "schedule_runs",
        "started_at",
        existing_type=sa.DateTime(timezone=True),
        nullable=False,
        server_default=sa.func.now(),
    )
    op.alter_column(
        "schedule_runs", "status", existing_type=sa.String(32), server_default="running"
    )
    for column in ("queued_at", "scheduled_for", "activity_id", "user_id"):
        op.drop_column("schedule_runs", column)

    op.drop_index("ix_schedules_tenant_wing", table_name="schedules")
    op.drop_constraint("fk_schedule_tenant_wing", "schedules", type_="foreignkey")
    op.drop_constraint("uq_schedule_owner_name", "schedules", type_="unique")
    # Friendly timings have no cron, and personal schedules may reuse org names.
    op.execute("DELETE FROM schedules WHERE cron_expression IS NULL OR scope <> 'org'")
    op.create_unique_constraint("uq_schedule_tenant_name", "schedules", ["tenant_id", "name"])
    op.alter_column("schedules", "cron_expression", existing_type=sa.String(255), nullable=False)
    for column in ("timing", "audience_user_ids", "audience", "wing_id", "owner_user_id", "scope"):
        op.drop_column("schedules", column)
