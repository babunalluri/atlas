"""Add versioned custom HTML dashboards to wings.

Revision ID: 20261223_0003
Revises: 20261223_0002
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0003"
down_revision = "20261223_0002"
branch_labels = None
depends_on = None

TABLES = ("wing_dashboards", "wing_dashboard_versions")


def upgrade() -> None:
    op.create_table(
        "wing_dashboards",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("wing_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("icon", sa.String(length=40), nullable=False, server_default="dashboard"),
        sa.Column("position", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("html", sa.Text(), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("allowed_targets", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("updated_by", sa.String(length=255), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "wing_id"],
            ["wings.tenant_id", "wings.id"],
            ondelete="CASCADE",
            name="fk_wing_dashboard_tenant_wing",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_wing_dashboard_tenant_id"),
    )
    op.create_index("ix_wing_dashboards_tenant_id", "wing_dashboards", ["tenant_id"])
    op.create_index("ix_wing_dashboards_wing_id", "wing_dashboards", ["wing_id"])

    op.create_table(
        "wing_dashboard_versions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("dashboard_id", sa.Uuid(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("icon", sa.String(length=40), nullable=False),
        sa.Column("html", sa.Text(), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("allowed_targets", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("created_by", sa.String(length=255), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "dashboard_id"],
            ["wing_dashboards.tenant_id", "wing_dashboards.id"],
            ondelete="CASCADE",
            name="fk_wing_dashboard_version_tenant_dashboard",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "tenant_id", "dashboard_id", "version", name="uq_wing_dashboard_version"
        ),
    )
    op.create_index(
        "ix_wing_dashboard_versions_tenant_id", "wing_dashboard_versions", ["tenant_id"]
    )
    op.create_index(
        "ix_wing_dashboard_versions_dashboard_id",
        "wing_dashboard_versions",
        ["dashboard_id"],
    )

    for table in TABLES:
        op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
        op.execute(
            f"""
            CREATE POLICY tenant_isolation_{table} ON {table}
            USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
            WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
            """
        )


def downgrade() -> None:
    for table in reversed(TABLES):
        op.drop_table(table)
