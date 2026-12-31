"""Atlas's own sign-in: users, linked Google/Microsoft accounts, sessions, keys, links.

These tables are global (like ``tenants``): an account exists before any tenant
context is known. No row-level security; only the auth code reads them.

Revision ID: 20261224_0012
Revises: 20261223_0011
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0012"
down_revision = "20261223_0011"
branch_labels = None
depends_on = None


def _ts(name: str, *, nullable: bool = True, default: bool = False) -> sa.Column:
    return sa.Column(
        name,
        sa.DateTime(timezone=True),
        nullable=nullable,
        server_default=sa.func.now() if default else None,
    )


def upgrade() -> None:
    op.create_table(
        "auth_users",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("email", sa.String(320), nullable=False, unique=True),
        sa.Column("display_name", sa.String(255), nullable=False, server_default=""),
        sa.Column("password_hash", sa.String(512)),
        sa.Column("org_id", sa.String(255)),
        sa.Column("platform_admin", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("email_verified", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("failed_logins", sa.Integer(), nullable=False, server_default="0"),
        _ts("locked_until"),
        _ts("password_changed_at"),
        _ts("last_login_at"),
        _ts("created_at", nullable=False, default=True),
        _ts("updated_at", nullable=False, default=True),
    )
    op.create_index("ix_auth_users_org_id", "auth_users", ["org_id"])

    op.create_table(
        "auth_external_identities",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("provider", sa.String(32), nullable=False),
        sa.Column("subject", sa.String(255), nullable=False),
        sa.Column("email", sa.String(320)),
        _ts("created_at", nullable=False, default=True),
        _ts("last_login_at"),
        sa.UniqueConstraint("provider", "subject", name="uq_auth_external_identity_subject"),
    )
    op.create_index(
        "ix_auth_external_identities_user_id", "auth_external_identities", ["user_id"]
    )

    op.create_table(
        "auth_sessions",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("method", sa.String(16), nullable=False),
        sa.Column("user_agent", sa.String(255)),
        sa.Column("ip", sa.String(64)),
        _ts("created_at", nullable=False),
        _ts("last_seen_at", nullable=False),
        _ts("idle_expires_at", nullable=False),
        _ts("expires_at", nullable=False),
        _ts("revoked_at"),
        sa.Column("revoke_reason", sa.String(64)),
    )
    op.create_index("ix_auth_sessions_user_id", "auth_sessions", ["user_id"])

    op.create_table(
        "auth_refresh_tokens",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "session_id",
            sa.Uuid(),
            sa.ForeignKey("auth_sessions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("token_hash", sa.String(64), nullable=False, unique=True),
        _ts("created_at", nullable=False),
        _ts("used_at"),
    )
    op.create_index("ix_auth_refresh_tokens_session_id", "auth_refresh_tokens", ["session_id"])

    op.create_table(
        "auth_signing_keys",
        sa.Column("kid", sa.String(64), primary_key=True),
        sa.Column("private_key_encrypted", sa.Text(), nullable=False),
        sa.Column("key_version", sa.String(64), nullable=False),
        sa.Column("public_jwk", sa.JSON(), nullable=False),
        _ts("created_at", nullable=False),
        _ts("retired_at"),
    )

    op.create_table(
        "auth_action_tokens",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("purpose", sa.String(24), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("created_by", sa.String(255)),
        _ts("created_at", nullable=False),
        _ts("expires_at", nullable=False),
        _ts("used_at"),
        sa.CheckConstraint(
            "purpose IN ('reset_password', 'invite')", name="ck_auth_action_tokens_purpose"
        ),
    )
    op.create_index("ix_auth_action_tokens_user_id", "auth_action_tokens", ["user_id"])


def downgrade() -> None:
    op.drop_index("ix_auth_action_tokens_user_id", table_name="auth_action_tokens")
    op.drop_table("auth_action_tokens")
    op.drop_table("auth_signing_keys")
    op.drop_index("ix_auth_refresh_tokens_session_id", table_name="auth_refresh_tokens")
    op.drop_table("auth_refresh_tokens")
    op.drop_index("ix_auth_sessions_user_id", table_name="auth_sessions")
    op.drop_table("auth_sessions")
    op.drop_index("ix_auth_external_identities_user_id", table_name="auth_external_identities")
    op.drop_table("auth_external_identities")
    op.drop_index("ix_auth_users_org_id", table_name="auth_users")
    op.drop_table("auth_users")
