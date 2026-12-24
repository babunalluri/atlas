"""Support Mode: one-time links a platform admin uses to sign in as someone, and the
mark on the sessions they start.

Revision ID: 20261224_0028
Revises: 20261224_0027
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0028"
down_revision = "20261224_0027"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Global like the other auth tables: only platform admins and sign-in read it.
    op.create_table(
        "auth_support_grants",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("admin_user_id", sa.String(255), nullable=False),
        sa.Column("admin_email", sa.String(320), nullable=False, server_default=""),
        sa.Column(
            "user_id",
            sa.Uuid(),
            sa.ForeignKey("auth_users.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("target", sa.String(8), nullable=False),
        sa.Column("reason", sa.String(500), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True)),
        sa.Column("cancelled_at", sa.DateTime(timezone=True)),
        sa.UniqueConstraint("token_hash", name="uq_auth_support_grants_token_hash"),
        sa.CheckConstraint("target IN ('user', 'admin')", name="ck_auth_support_grants_target"),
    )
    for column in ("admin_user_id", "user_id", "tenant_id"):
        op.create_index(f"ix_auth_support_grants_{column}", "auth_support_grants", [column])
    op.add_column(
        "auth_sessions",
        sa.Column(
            "support_grant_id",
            sa.Uuid(),
            sa.ForeignKey(
                "auth_support_grants.id",
                ondelete="SET NULL",
                name="fk_auth_sessions_support_grant_id",
            ),
        ),
    )
    op.create_index("ix_auth_sessions_support_grant_id", "auth_sessions", ["support_grant_id"])


def downgrade() -> None:
    # A support session must not outlive the record of who started it.
    op.execute(
        "UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'support_removed' "
        "WHERE method = 'support' AND revoked_at IS NULL"
    )
    op.drop_index("ix_auth_sessions_support_grant_id", table_name="auth_sessions")
    op.drop_constraint("fk_auth_sessions_support_grant_id", "auth_sessions", type_="foreignkey")
    op.drop_column("auth_sessions", "support_grant_id")
    for column in ("admin_user_id", "user_id", "tenant_id"):
        op.drop_index(f"ix_auth_support_grants_{column}", table_name="auth_support_grants")
    op.drop_table("auth_support_grants")
