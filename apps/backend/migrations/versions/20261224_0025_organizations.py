"""Organizations: User Signup and Features on each organization, its own OIDC and SAML
sign-in, embedding settings, and the SAML replay guard.

Revision ID: 20261224_0025
Revises: 20261224_0024
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "20261224_0025"
down_revision = "20261224_0024"
branch_labels = None
depends_on = None

ROLE = postgresql.ENUM(name="role", create_type=False)
TENANT_POLICY = """
    CREATE POLICY tenant_isolation_{table} ON {table}
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""
TABLES = ("org_oidc_settings", "org_saml_settings", "org_embed_settings")


def _common(table: str) -> list[sa.Column | sa.Constraint]:
    return [
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("updated_by", sa.String(255), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.UniqueConstraint("tenant_id", name=f"uq_{table}_tenant"),
    ]


def _signup() -> list[sa.Column]:
    return [
        sa.Column("allow_signup", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("signup_domains", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("signup_role", ROLE, nullable=False, server_default="end_user"),
    ]


def upgrade() -> None:
    op.add_column(
        "tenants",
        sa.Column("signup_enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.add_column(
        "tenants",
        sa.Column("signup_domains", sa.JSON(), nullable=False, server_default="[]"),
    )
    op.add_column(
        "tenants",
        sa.Column("signup_role", ROLE, nullable=False, server_default="end_user"),
    )
    op.add_column("tenants", sa.Column("features", sa.JSON(), nullable=False, server_default="{}"))
    # Organization sign-in names its provider "oidc:<org id>" or "saml:<org id>".
    op.alter_column(
        "auth_external_identities",
        "provider",
        existing_type=sa.String(32),
        type_=sa.String(64),
        existing_nullable=False,
    )

    op.create_table(
        "org_oidc_settings",
        *_common("org_oidc_settings"),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("issuer", sa.String(500), nullable=False),
        sa.Column("client_id", sa.String(255), nullable=False),
        sa.Column("encrypted_client_secret", sa.Text(), nullable=True),
        sa.Column("key_version", sa.String(32), nullable=True),
        sa.Column("scopes", sa.String(500), nullable=False, server_default="openid email profile"),
        sa.Column("endpoints", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("subject_claim", sa.String(16), nullable=False, server_default="email"),
        sa.Column("extra_params", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("keep_tokens", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("email_claim", sa.String(100), nullable=False, server_default=""),
        sa.Column("first_name_claim", sa.String(100), nullable=False, server_default=""),
        sa.Column("last_name_claim", sa.String(100), nullable=False, server_default=""),
        *_signup(),
    )
    op.create_table(
        "org_saml_settings",
        *_common("org_saml_settings"),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("idp_entity_id", sa.String(500), nullable=False),
        sa.Column("idp_sso_url", sa.String(1000), nullable=False),
        sa.Column("idp_slo_url", sa.String(1000), nullable=False, server_default=""),
        sa.Column("idp_cert_pem", sa.Text(), nullable=False),
        sa.Column("name_id_format", sa.String(32), nullable=False, server_default="emailAddress"),
        sa.Column("want_assertions_signed", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("want_response_signed", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("allow_idp_initiated", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("email_attribute", sa.String(200), nullable=False, server_default=""),
        sa.Column("first_name_attribute", sa.String(200), nullable=False, server_default=""),
        sa.Column("last_name_attribute", sa.String(200), nullable=False, server_default=""),
        *_signup(),
    )
    op.create_table(
        "org_embed_settings",
        *_common("org_embed_settings"),
        sa.Column("allowed_origins", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("token_signin", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("verify_url", sa.String(1000), nullable=False, server_default=""),
        sa.Column("verify_method", sa.String(8), nullable=False, server_default="GET"),
        sa.Column("timeout_seconds", sa.Integer(), nullable=False, server_default="5"),
        sa.Column("lowercase_user_id", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("user_id_field", sa.String(200), nullable=False, server_default=""),
        sa.Column("user_id_template", sa.String(200), nullable=False, server_default=""),
        sa.Column("encrypted_headers", sa.Text(), nullable=True),
        sa.Column("key_version", sa.String(32), nullable=True),
        sa.Column("id_token_signin", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    for table in TABLES:
        op.create_index(f"ix_{table}_tenant_id", table, ["tenant_id"])
        op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
        op.execute(TENANT_POLICY.format(table=table))

    # Global: an assertion id is refused while it is still valid (no tenant row policy).
    op.create_table(
        "saml_seen_assertions",
        sa.Column("assertion_id", sa.String(255), primary_key=True),
        sa.Column("tenant_id", sa.Uuid(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("saml_seen_assertions")
    for table in reversed(TABLES):
        op.execute(f"DROP POLICY IF EXISTS tenant_isolation_{table} ON {table}")
        op.drop_index(f"ix_{table}_tenant_id", table_name=table)
        op.drop_table(table)
    op.execute("DELETE FROM auth_external_identities WHERE length(provider) > 32")
    op.alter_column(
        "auth_external_identities",
        "provider",
        existing_type=sa.String(64),
        type_=sa.String(32),
        existing_nullable=False,
    )
    op.drop_column("tenants", "features")
    op.drop_column("tenants", "signup_role")
    op.drop_column("tenants", "signup_domains")
    op.drop_column("tenants", "signup_enabled")
