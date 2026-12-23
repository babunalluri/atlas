"""Add wings: a business-role layer above teams and workflows.

Revision ID: 20261223_0002
Revises: 20261223_0001
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0002"
down_revision = "20261223_0001"
branch_labels = None
depends_on = None

TABLES = ("departments", "wings", "wing_members", "wing_assignments")


def _timestamps() -> list[sa.Column]:
    return [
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
    ]


def _tenant_fk() -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE")


def upgrade() -> None:
    op.create_table(
        "departments",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        *_timestamps(),
        _tenant_fk(),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("tenant_id", "name", name="uq_department_tenant_name"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_department_tenant_id"),
    )
    op.create_index("ix_departments_tenant_id", "departments", ["tenant_id"])

    wing_status = sa.Enum("draft", "active", "inactive", name="wingstatus")
    op.create_table(
        "wings",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("slug", sa.String(length=100), nullable=False),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("designation", sa.Text(), nullable=False, server_default=""),
        sa.Column("intro", sa.Text(), nullable=False, server_default=""),
        sa.Column("department_id", sa.Uuid(), nullable=True),
        sa.Column("category", sa.String(length=100), nullable=True),
        sa.Column("avatar_url", sa.String(length=1000), nullable=True),
        sa.Column("status", wing_status, nullable=False, server_default="draft"),
        sa.Column("kpis", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("created_by", sa.String(length=255), nullable=False),
        *_timestamps(),
        _tenant_fk(),
        sa.ForeignKeyConstraint(
            ["department_id"], ["departments.id"], ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_wing_tenant_id"),
    )
    op.create_index("ix_wings_tenant_id", "wings", ["tenant_id"])
    op.create_index("uq_wing_tenant_slug", "wings", ["tenant_id", "slug"], unique=True)

    op.create_table(
        "wing_members",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("wing_id", sa.Uuid(), nullable=False),
        sa.Column("target_type", sa.String(length=16), nullable=False),
        sa.Column("team_config_id", sa.Uuid(), nullable=True),
        sa.Column("workflow_config_id", sa.Uuid(), nullable=True),
        sa.Column("position", sa.Integer(), nullable=False, server_default="0"),
        *_timestamps(),
        _tenant_fk(),
        sa.ForeignKeyConstraint(
            ["tenant_id", "wing_id"],
            ["wings.tenant_id", "wings.id"],
            ondelete="CASCADE",
            name="fk_wing_member_tenant_wing",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "team_config_id"],
            ["team_configs.tenant_id", "team_configs.id"],
            ondelete="CASCADE",
            name="fk_wing_member_tenant_team",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id"],
            ["workflow_configs.tenant_id", "workflow_configs.id"],
            ondelete="CASCADE",
            name="fk_wing_member_tenant_workflow",
        ),
        sa.CheckConstraint(
            "(target_type = 'team' AND team_config_id IS NOT NULL "
            "AND workflow_config_id IS NULL) OR "
            "(target_type = 'workflow' AND workflow_config_id IS NOT NULL "
            "AND team_config_id IS NULL)",
            name="ck_wing_member_target",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("wing_id", "team_config_id", name="uq_wing_member_team"),
        sa.UniqueConstraint(
            "wing_id", "workflow_config_id", name="uq_wing_member_workflow"
        ),
    )
    op.create_index("ix_wing_members_tenant_id", "wing_members", ["tenant_id"])
    op.create_index("ix_wing_members_wing_id", "wing_members", ["wing_id"])
    op.create_index(
        "ix_wing_members_tenant_team", "wing_members", ["tenant_id", "team_config_id"]
    )
    op.create_index(
        "ix_wing_members_tenant_workflow",
        "wing_members",
        ["tenant_id", "workflow_config_id"],
    )

    op.create_table(
        "wing_assignments",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("wing_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.String(length=255), nullable=False),
        sa.Column("assigned_by", sa.String(length=255), nullable=False),
        *_timestamps(),
        _tenant_fk(),
        sa.ForeignKeyConstraint(
            ["tenant_id", "wing_id"],
            ["wings.tenant_id", "wings.id"],
            ondelete="CASCADE",
            name="fk_wing_assignment_tenant_wing",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "tenant_id", "wing_id", "user_id", name="uq_wing_assignment_tenant_wing_user"
        ),
    )
    op.create_index("ix_wing_assignments_tenant_id", "wing_assignments", ["tenant_id"])
    op.create_index("ix_wing_assignments_wing_id", "wing_assignments", ["wing_id"])
    op.create_index("ix_wing_assignments_user_id", "wing_assignments", ["user_id"])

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
    sa.Enum(name="wingstatus").drop(op.get_bind(), checkfirst=True)
