"""Slack people: what Slack said about each user who wrote to a binding (to match them to
members), and the Slack events already taken.

Revision ID: 20261224_0029
Revises: 20261224_0028
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0029"
down_revision = "20261224_0028"
branch_labels = None
depends_on = None

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_channel_identities ON channel_identities
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""


def upgrade() -> None:
    op.create_table(
        "channel_identities",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "binding_id",
            sa.Uuid(),
            sa.ForeignKey("channel_bindings.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("external_user", sa.String(64), nullable=False),
        sa.Column("workspace", sa.String(64), nullable=False, server_default=""),
        sa.Column("display_name", sa.String(255), nullable=False, server_default=""),
        sa.Column("email", sa.String(320), nullable=True),
        sa.Column("problem", sa.String(64), nullable=True),
        sa.Column("checked_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("binding_id", "external_user", name="uq_channel_identity_user"),
    )
    op.create_index("ix_channel_identities_tenant_id", "channel_identities", ["tenant_id"])
    op.execute("ALTER TABLE channel_identities ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE channel_identities FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY)

    # Global: Slack event ids are taken once, whichever org they are for.
    op.create_table(
        "channel_events",
        sa.Column("event_key", sa.String(255), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("received_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("channel_events")
    op.execute("DROP POLICY IF EXISTS tenant_isolation_channel_identities ON channel_identities")
    op.drop_index("ix_channel_identities_tenant_id", table_name="channel_identities")
    op.drop_table("channel_identities")
