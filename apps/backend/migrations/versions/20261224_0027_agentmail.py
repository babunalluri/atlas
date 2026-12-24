"""AgentMail: inboxes an organization's agents send from and receive at, and the webhook
events already handled.

Revision ID: 20261224_0027
Revises: 20261224_0026
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0027"
down_revision = "20261224_0026"
branch_labels = None
depends_on = None

# The tool kinds allowed before this revision (see 20261224_0016_integrations).
TOOL_KINDS = (
    "'http', 'openapi', 'python_toolkit', 'custom_python', 'mcp', 'tenant_python', 'integration'"
)

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_agentmail_inboxes ON agentmail_inboxes
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""


def upgrade() -> None:
    # Each inbox gives its organization a managed tool of its own kind.
    op.drop_constraint("ck_tool_definition_provider", "tool_definitions", type_="check")
    op.create_check_constraint(
        "ck_tool_definition_provider",
        "tool_definitions",
        f"kind IN ({TOOL_KINDS}, 'agentmail')",
    )

    op.create_table(
        "agentmail_inboxes",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("inbox_id", sa.String(320), nullable=False),
        sa.Column("encrypted_api_key", sa.Text(), nullable=False),
        sa.Column("api_key_version", sa.String(32), nullable=False),
        sa.Column("encrypted_webhook_secret", sa.Text(), nullable=True),
        sa.Column("webhook_key_version", sa.String(32), nullable=True),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("target_kind", sa.String(16), nullable=True),
        sa.Column("target_id", sa.Uuid(), nullable=True),
        sa.Column("last_event_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_error", sa.String(300), nullable=True),
        sa.Column("created_by", sa.String(255), nullable=False),
        sa.Column("updated_by", sa.String(255), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        # Unique across every org (row-level security doesn't hide it from the index).
        sa.UniqueConstraint("inbox_id", name="uq_agentmail_inboxes_inbox_id"),
        sa.CheckConstraint(
            "target_kind IS NULL OR target_kind IN ('team', 'workflow')",
            name="ck_agentmail_inboxes_target_kind",
        ),
    )
    op.create_index("ix_agentmail_inboxes_tenant_id", "agentmail_inboxes", ["tenant_id"])
    op.execute("ALTER TABLE agentmail_inboxes ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE agentmail_inboxes FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY)

    # Global: an event id is handled once, whichever org it is for.
    op.create_table(
        "agentmail_events",
        sa.Column("event_id", sa.String(255), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("received_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    # Inbox tools may still be bound to agents and flows: keep them (inactive) and check
    # only new rows, as 20261224_0016 does for integration tools.
    op.execute("UPDATE tool_definitions SET active = false WHERE kind = 'agentmail'")
    op.drop_constraint("ck_tool_definition_provider", "tool_definitions", type_="check")
    op.execute(
        "ALTER TABLE tool_definitions ADD CONSTRAINT ck_tool_definition_provider "
        f"CHECK (kind IN ({TOOL_KINDS})) NOT VALID"
    )
    op.drop_table("agentmail_events")
    op.execute("DROP POLICY IF EXISTS tenant_isolation_agentmail_inboxes ON agentmail_inboxes")
    op.drop_index("ix_agentmail_inboxes_tenant_id", table_name="agentmail_inboxes")
    op.drop_table("agentmail_inboxes")
