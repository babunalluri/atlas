"""Notifications: types, activity links, system notifications and Web Push devices.

Revision ID: 20261224_0014
Revises: 20261224_0013
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0014"
down_revision = "20261224_0013"
branch_labels = None
depends_on = None

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_{table} ON {table}
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""


def upgrade() -> None:
    op.add_column(
        "user_notifications",
        sa.Column("type", sa.String(32), nullable=False, server_default="general"),
    )
    op.add_column(
        "user_notifications",
        sa.Column("source", sa.String(16), nullable=False, server_default="admin"),
    )
    op.add_column("user_notifications", sa.Column("activity_id", sa.Uuid()))
    op.add_column("user_notifications", sa.Column("link", sa.String(500)))

    op.create_table(
        "push_subscriptions",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("user_id", sa.String(255), nullable=False),
        sa.Column("endpoint", sa.String(1000), nullable=False),
        sa.Column("p256dh", sa.String(255), nullable=False),
        sa.Column("auth", sa.String(255), nullable=False),
        sa.Column("label", sa.String(120), nullable=False, server_default=""),
        sa.Column("last_sent_at", sa.DateTime(timezone=True)),
        sa.Column("failures", sa.Integer(), nullable=False, server_default="0"),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.UniqueConstraint("tenant_id", "endpoint", name="uq_push_subscription_endpoint"),
    )
    op.create_index("ix_push_subscriptions_tenant_id", "push_subscriptions", ["tenant_id"])
    op.create_index(
        "ix_push_subscriptions_user", "push_subscriptions", ["tenant_id", "user_id"]
    )
    op.execute("ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE push_subscriptions FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY.format(table="push_subscriptions"))

    op.create_table(
        "web_push_keys",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("public_key", sa.String(200), nullable=False),
        sa.Column("private_key_encrypted", sa.Text(), nullable=False),
        sa.Column("key_version", sa.String(64), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    )


def downgrade() -> None:
    op.drop_table("web_push_keys")
    op.drop_table("push_subscriptions")
    for column in ("link", "activity_id", "source", "type"):
        op.drop_column("user_notifications", column)
