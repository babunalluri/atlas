"""Secrets & Variables: org values for tools, and platform values shared by every org.

Revision ID: 20261224_0024
Revises: 20261224_0023
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0024"
down_revision = "20261224_0023"
branch_labels = None
depends_on = None

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_{table} ON {table}
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""

VALUE_CHECK = (
    "(kind = 'secret' AND encrypted_value IS NOT NULL AND value IS NULL)"
    " OR (kind = 'variable' AND value IS NOT NULL AND encrypted_value IS NULL)"
)


def _value_columns() -> list[sa.Column]:
    return [
        sa.Column("name", sa.String(64), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("value", sa.Text(), nullable=True),
        sa.Column("encrypted_value", sa.Text(), nullable=True),
        sa.Column("key_version", sa.String(32), nullable=True),
    ]


def _audit_columns() -> list[sa.Column]:
    return [
        sa.Column("created_by", sa.String(255), nullable=False),
        sa.Column("updated_by", sa.String(255), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    ]


def upgrade() -> None:
    op.create_table(
        "org_variables",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        *_value_columns(),
        *_audit_columns(),
        sa.CheckConstraint("kind IN ('secret', 'variable')", name="ck_org_variables_kind"),
        sa.CheckConstraint(VALUE_CHECK, name="ck_org_variables_value"),
        sa.UniqueConstraint("tenant_id", "name", name="uq_org_variables_tenant_name"),
    )
    op.create_index("ix_org_variables_tenant_id", "org_variables", ["tenant_id"])
    op.execute("ALTER TABLE org_variables ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE org_variables FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY.format(table="org_variables"))

    # Shared by every org: no tenant, so no row-level policy. Secrets stay encrypted.
    op.create_table(
        "platform_variables",
        sa.Column("id", sa.Uuid(), primary_key=True),
        *_value_columns(),
        sa.Column("description", sa.String(500), nullable=False, server_default=""),
        sa.Column("exposure", sa.String(32), nullable=False, server_default="platform_tools"),
        sa.Column("tools", sa.JSON(), nullable=False, server_default="[]"),
        *_audit_columns(),
        sa.CheckConstraint("kind IN ('secret', 'variable')", name="ck_platform_variables_kind"),
        sa.CheckConstraint(
            "exposure IN ('platform_tools', 'all_tools')", name="ck_platform_variables_exposure"
        ),
        sa.CheckConstraint(VALUE_CHECK, name="ck_platform_variables_value"),
        sa.UniqueConstraint("name", name="uq_platform_variables_name"),
    )


def downgrade() -> None:
    op.drop_table("platform_variables")
    op.execute("DROP POLICY IF EXISTS tenant_isolation_org_variables ON org_variables")
    op.drop_index("ix_org_variables_tenant_id", table_name="org_variables")
    op.drop_table("org_variables")
