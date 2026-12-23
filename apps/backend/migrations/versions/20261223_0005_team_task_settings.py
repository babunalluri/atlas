"""Task settings on team versions, Lite mode, and team templates.

Revision ID: 20261223_0005
Revises: 20261223_0004
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0005"
down_revision = "20261223_0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("team_versions", sa.Column("settings", sa.JSON(), nullable=True))
    op.create_table(
        "team_templates",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("category", sa.String(100), nullable=True),
        sa.Column("payload", sa.JSON(), nullable=False),
        sa.Column("created_by", sa.String(255), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.UniqueConstraint("tenant_id", "id", name="uq_team_template_tenant_id"),
    )
    op.create_index("ix_team_templates_tenant_id", "team_templates", ["tenant_id"])
    op.create_index("ix_team_templates_tenant_name", "team_templates", ["tenant_id", "name"])
    op.execute("ALTER TABLE team_templates ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE team_templates FORCE ROW LEVEL SECURITY")
    op.execute(
        """
        CREATE POLICY tenant_isolation_team_templates ON team_templates
        USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        """
    )


def downgrade() -> None:
    op.drop_table("team_templates")
    op.drop_column("team_versions", "settings")
