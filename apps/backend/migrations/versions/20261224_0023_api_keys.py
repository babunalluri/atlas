"""API keys: keys that act as a person or a service account; service accounts become accounts.

Each old service account token moves to api_keys unchanged (same hash, so it keeps working):
- admin scopes become the Admin role, anything else the Member role;
- MCP scopes stay on the key;
- wing scopes become wing assignments for every wing, which is what those tokens reached before.
Revoked tokens are not moved; their accounts are turned off.

Revision ID: 20261224_0023
Revises: 20261224_0022
"""

from __future__ import annotations

import json
import uuid

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "20261224_0023"
down_revision = "20261224_0022"
branch_labels = None
depends_on = None

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_{table} ON {table}
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""

ROLE = postgresql.ENUM(name="role", create_type=False)
ADMIN_SCOPES = {"agent_os:admin", "*"}
WING_SCOPES = {"wings:read", "wings:run", "wings:tools"}


def upgrade() -> None:
    op.add_column(
        "service_accounts",
        sa.Column("role", ROLE, nullable=False, server_default="end_user"),
    )
    op.add_column("service_accounts", sa.Column("department_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_service_accounts_department",
        "service_accounts",
        "departments",
        ["department_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.add_column(
        "service_accounts",
        sa.Column("purpose", sa.String(500), nullable=False, server_default=""),
    )
    op.add_column(
        "service_accounts",
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.alter_column("service_accounts", "token_prefix", existing_type=sa.String(24), nullable=True)
    op.alter_column("service_accounts", "token_hash", existing_type=sa.String(64), nullable=True)

    op.create_table(
        "api_keys",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("description", sa.String(255), nullable=False, server_default=""),
        sa.Column("key_prefix", sa.String(32), nullable=False),
        sa.Column("key_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("subject_type", sa.String(16), nullable=False),
        sa.Column("subject_id", sa.String(255), nullable=False),
        sa.Column("role", ROLE, nullable=False, server_default="end_user"),
        sa.Column("read_only", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("scopes", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.String(255), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.CheckConstraint(
            "subject_type IN ('user', 'service_account')", name="ck_api_keys_subject_type"
        ),
    )
    op.create_index("ix_api_keys_tenant_id", "api_keys", ["tenant_id"])
    op.create_index(
        "ix_api_keys_tenant_subject", "api_keys", ["tenant_id", "subject_type", "subject_id"]
    )
    op.execute("ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE api_keys FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY.format(table="api_keys"))

    _move_tokens()


def _move_tokens() -> None:
    bind = op.get_bind()
    tenants = [row[0] for row in bind.execute(sa.text("SELECT id FROM tenants"))]
    for tenant_id in tenants:
        # Row-level security is forced: work inside each tenant.
        bind.execute(
            sa.text("SELECT set_config('app.tenant_id', :tenant, true)"),
            {"tenant": str(tenant_id)},
        )
        accounts = bind.execute(
            sa.text(
                "SELECT id, name, token_prefix, token_hash, scopes, created_by, "
                "last_used_at, expires_at, revoked_at FROM service_accounts "
                "WHERE tenant_id = :tenant AND token_hash IS NOT NULL"
            ),
            {"tenant": tenant_id},
        ).fetchall()
        wings = [
            row[0]
            for row in bind.execute(
                sa.text("SELECT id FROM wings WHERE tenant_id = :tenant"), {"tenant": tenant_id}
            )
        ]
        for account in accounts:
            scopes = account.scopes
            if isinstance(scopes, str):
                scopes = json.loads(scopes or "[]")
            scopes = set(scopes or [])
            role = "tenant_admin" if scopes & ADMIN_SCOPES else "end_user"
            if account.revoked_at is not None:
                bind.execute(
                    sa.text(
                        "UPDATE service_accounts SET is_active = false, token_hash = NULL "
                        "WHERE id = :id"
                    ),
                    {"id": account.id},
                )
                continue
            bind.execute(
                sa.text(
                    "INSERT INTO api_keys (id, tenant_id, description, key_prefix, key_hash, "
                    "subject_type, subject_id, role, read_only, scopes, is_active, expires_at, "
                    "last_used_at, created_by) VALUES (:id, :tenant, :description, :prefix, "
                    ":hash, 'service_account', :subject, CAST(:role AS role), false, "
                    "CAST(:scopes AS json), true, :expires_at, :last_used_at, :created_by)"
                ),
                {
                    "id": uuid.uuid4(),
                    "tenant": tenant_id,
                    "description": f"{account.name} (token from before API keys)"[:255],
                    "prefix": (account.token_prefix or "agno_pat_…")[:32],
                    "hash": account.token_hash,
                    "subject": str(account.id),
                    "role": role,
                    "scopes": json.dumps(sorted(s for s in scopes if s.startswith("mcp:"))),
                    "expires_at": account.expires_at,
                    "last_used_at": account.last_used_at,
                    "created_by": account.created_by,
                },
            )
            bind.execute(
                sa.text(
                    "UPDATE service_accounts SET role = CAST(:role AS role), token_hash = NULL "
                    "WHERE id = :id"
                ),
                {"id": account.id, "role": role},
            )
            if scopes & (WING_SCOPES | ADMIN_SCOPES):
                for wing_id in wings:
                    bind.execute(
                        sa.text(
                            "INSERT INTO wing_assignments (id, tenant_id, wing_id, user_id, "
                            "assigned_by, created_at, updated_at) VALUES (:id, :tenant, :wing, "
                            ":user, 'migration', now(), now()) ON CONFLICT DO NOTHING"
                        ),
                        {
                            "id": uuid.uuid4(),
                            "tenant": tenant_id,
                            "wing": wing_id,
                            "user": f"sa:{account.id}",
                        },
                    )


def downgrade() -> None:
    bind = op.get_bind()
    tenants = [row[0] for row in bind.execute(sa.text("SELECT id FROM tenants"))]
    for tenant_id in tenants:
        bind.execute(
            sa.text("SELECT set_config('app.tenant_id', :tenant, true)"),
            {"tenant": str(tenant_id)},
        )
        # Give each service account back one token: its most recent active key.
        bind.execute(
            sa.text(
                "UPDATE service_accounts AS sa SET token_hash = k.key_hash, "
                "token_prefix = LEFT(k.key_prefix, 24) FROM ("
                "  SELECT DISTINCT ON (subject_id) subject_id, key_hash, key_prefix "
                "  FROM api_keys WHERE tenant_id = :tenant AND subject_type = 'service_account' "
                "  AND is_active ORDER BY subject_id, created_at DESC"
                ") AS k WHERE sa.id::text = k.subject_id AND sa.tenant_id = :tenant"
            ),
            {"tenant": tenant_id},
        )
        bind.execute(
            sa.text(
                "UPDATE service_accounts SET revoked_at = COALESCE(revoked_at, now()), "
                "token_prefix = COALESCE(token_prefix, 'removed'), "
                "token_hash = COALESCE(token_hash, md5(id::text) || md5(random()::text)) "
                "WHERE tenant_id = :tenant AND token_hash IS NULL"
            ),
            {"tenant": tenant_id},
        )
    op.execute("DROP POLICY IF EXISTS tenant_isolation_api_keys ON api_keys")
    op.drop_table("api_keys")
    op.alter_column("service_accounts", "token_hash", existing_type=sa.String(64), nullable=False)
    op.alter_column("service_accounts", "token_prefix", existing_type=sa.String(24), nullable=False)
    op.drop_column("service_accounts", "is_active")
    op.drop_column("service_accounts", "purpose")
    op.drop_constraint("fk_service_accounts_department", "service_accounts", type_="foreignkey")
    op.drop_column("service_accounts", "department_id")
    op.drop_column("service_accounts", "role")
