"""Integrations: connected apps a workspace offers, scoped connections and people's links.

Revision ID: 20261224_0016
Revises: 20261224_0015
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0016"
down_revision = "20261224_0015"
branch_labels = None
depends_on = None

TOOL_KINDS = "'http', 'openapi', 'python_toolkit', 'custom_python', 'mcp', 'tenant_python'"

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_{table} ON {table}
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""


def _tenant_column() -> sa.Column:
    return sa.Column(
        "tenant_id", sa.Uuid(), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )


def _timestamps() -> list[sa.Column]:
    return [
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    ]


def _protect(table: str) -> None:
    op.create_index(f"ix_{table}_tenant_id", table, ["tenant_id"])
    op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY.format(table=table))


def upgrade() -> None:
    # A connected app's tools are tool definitions of their own kind.
    op.drop_constraint("ck_tool_definition_provider", "tool_definitions", type_="check")
    op.create_check_constraint(
        "ck_tool_definition_provider",
        "tool_definitions",
        f"kind IN ({TOOL_KINDS}, 'integration')",
    )

    op.create_table(
        "integration_settings",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("enabled_keys", sa.JSON(), nullable=False),
        sa.Column("redirect_origins", sa.JSON(), nullable=False),
        sa.Column("updated_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", name="uq_integration_settings_tenant"),
    )
    _protect("integration_settings")

    op.create_table(
        "integration_instances",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("integration_key", sa.String(32), nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("scopes", sa.JSON(), nullable=False),
        sa.Column("client_id", sa.String(255), nullable=False, server_default=""),
        sa.Column("client_secret_encrypted", sa.Text(), nullable=True),
        sa.Column("key_version", sa.String(32), nullable=False, server_default="local-v1"),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint(
            "tenant_id", "integration_key", "name", name="uq_integration_instance_name"
        ),
    )
    _protect("integration_instances")

    op.create_table(
        "integration_connections",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("user_id", sa.String(255), nullable=False),
        sa.Column("integration_key", sa.String(32), nullable=False),
        sa.Column("instance_id", sa.String(36), nullable=False, server_default=""),
        sa.Column("account_id", sa.String(255), nullable=False, server_default=""),
        sa.Column("account_label", sa.String(320), nullable=False, server_default=""),
        sa.Column("scopes", sa.JSON(), nullable=False),
        sa.Column("access_token_encrypted", sa.Text(), nullable=False),
        sa.Column("refresh_token_encrypted", sa.Text(), nullable=True),
        sa.Column("key_version", sa.String(32), nullable=False, server_default="local-v1"),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("status", sa.String(32), nullable=False, server_default="active"),
        sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_error", sa.String(200), nullable=True),
        *_timestamps(),
        sa.UniqueConstraint(
            "tenant_id",
            "user_id",
            "integration_key",
            "instance_id",
            name="uq_integration_connection_slot",
        ),
    )
    op.create_index(
        "ix_integration_connections_key",
        "integration_connections",
        ["tenant_id", "integration_key"],
    )
    _protect("integration_connections")

    # No row-level security: the provider's callback has no workspace yet and finds the
    # flow by its state hash. Rows hold no tokens and are deleted when used.
    op.create_table(
        "integration_oauth_flows",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("user_id", sa.String(255), nullable=False),
        sa.Column("integration_key", sa.String(32), nullable=False),
        sa.Column("instance_id", sa.String(36), nullable=False, server_default=""),
        sa.Column("start_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("state_hash", sa.String(64), nullable=True, unique=True),
        sa.Column("browser_hash", sa.String(64), nullable=True),
        sa.Column("verifier_encrypted", sa.Text(), nullable=True),
        sa.Column("key_version", sa.String(32), nullable=False, server_default="local-v1"),
        sa.Column("return_to", sa.Text(), nullable=False, server_default=""),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index(
        "ix_integration_oauth_flows_expires", "integration_oauth_flows", ["expires_at"]
    )


def downgrade() -> None:
    # Integration tools may still be bound to agents and flows: keep them (inactive) and
    # check only new rows, rather than delete what people built on them.
    op.execute("UPDATE tool_definitions SET active = false WHERE kind = 'integration'")
    op.drop_constraint("ck_tool_definition_provider", "tool_definitions", type_="check")
    op.execute(
        "ALTER TABLE tool_definitions ADD CONSTRAINT ck_tool_definition_provider "
        f"CHECK (kind IN ({TOOL_KINDS})) NOT VALID"
    )
    op.drop_table("integration_oauth_flows")
    op.drop_table("integration_connections")
    op.drop_table("integration_instances")
    op.drop_table("integration_settings")
