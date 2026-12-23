"""Workspace LLM registry: nickname, provider, model, encrypted key, costs, defaults.

Revision ID: 20261223_0009
Revises: 20261223_0008
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0009"
down_revision = "20261223_0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "tenant_llms",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("nickname", sa.String(120), nullable=False),
        sa.Column("provider", sa.String(32), nullable=False),
        sa.Column("model_name", sa.String(255), nullable=False),
        sa.Column("base_url", sa.Text(), nullable=True),
        sa.Column("encrypted_api_key", sa.Text(), nullable=True),
        sa.Column("key_version", sa.String(64), nullable=True),
        sa.Column("extra_config", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("input_cost_per_million", sa.Numeric(12, 4), nullable=True),
        sa.Column("output_cost_per_million", sa.Numeric(12, 4), nullable=True),
        sa.Column("active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("is_default", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("is_lite_default", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("last_tested_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_test_ok", sa.Boolean(), nullable=True),
        sa.Column("last_test_error", sa.String(500), nullable=True),
        sa.Column("created_by", sa.String(255), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.UniqueConstraint("tenant_id", "id", name="uq_tenant_llm_tenant_id"),
        sa.UniqueConstraint("tenant_id", "nickname", name="uq_tenant_llm_nickname"),
    )
    op.create_index("ix_tenant_llms_tenant_id", "tenant_llms", ["tenant_id"])
    # At most one default and one lite default per workspace.
    op.create_index(
        "uq_tenant_llm_default",
        "tenant_llms",
        ["tenant_id"],
        unique=True,
        postgresql_where=sa.text("is_default"),
    )
    op.create_index(
        "uq_tenant_llm_lite_default",
        "tenant_llms",
        ["tenant_id"],
        unique=True,
        postgresql_where=sa.text("is_lite_default"),
    )
    op.execute("ALTER TABLE tenant_llms ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE tenant_llms FORCE ROW LEVEL SECURITY")
    op.execute(
        """
        CREATE POLICY tenant_isolation_tenant_llms ON tenant_llms
        USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        """
    )


def downgrade() -> None:
    op.drop_table("tenant_llms")
