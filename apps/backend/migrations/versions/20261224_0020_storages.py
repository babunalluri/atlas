"""Storages: workspace databases of tables and JSON records, kept in Postgres.

Revision ID: 20261224_0020
Revises: 20261224_0019
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "20261224_0020"
down_revision = "20261224_0019"
branch_labels = None
depends_on = None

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
    op.create_table(
        "storages",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("name", sa.String(64), nullable=False),
        sa.Column("display_name", sa.String(120), nullable=False, server_default=""),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("schema_mode", sa.String(16), nullable=False, server_default="schemaless"),
        sa.Column("quota_mb", sa.Integer(), nullable=False, server_default="100"),
        sa.Column("active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("used_bytes", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "id", name="uq_storage_tenant_id"),
        sa.UniqueConstraint("tenant_id", "name", name="uq_storage_name"),
        sa.CheckConstraint("schema_mode IN ('schemaless', 'schemafull')", name="ck_storage_mode"),
        sa.CheckConstraint("quota_mb BETWEEN 1 AND 10240", name="ck_storage_quota"),
    )
    _protect("storages")

    op.create_table(
        "storage_tables",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("storage_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(64), nullable=False),
        sa.Column("schema_mode", sa.String(16), nullable=False, server_default="schemaless"),
        sa.Column("fields", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("indexes", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("record_count", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("used_bytes", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "id", name="uq_storage_table_tenant_id"),
        sa.UniqueConstraint("tenant_id", "storage_id", "name", name="uq_storage_table_name"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "storage_id"],
            ["storages.tenant_id", "storages.id"],
            ondelete="CASCADE",
            name="fk_storage_table_storage",
        ),
        sa.CheckConstraint(
            "schema_mode IN ('schemaless', 'schemafull')", name="ck_storage_table_mode"
        ),
    )
    _protect("storage_tables")

    op.create_table(
        "storage_records",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("storage_id", sa.Uuid(), nullable=False),
        sa.Column("table_id", sa.Uuid(), nullable=False),
        sa.Column("key", sa.String(128), nullable=False),
        sa.Column("data", postgresql.JSONB(), nullable=False, server_default="{}"),
        sa.Column("size_bytes", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        sa.Column("updated_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "table_id", "key", name="uq_storage_record_key"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "table_id"],
            ["storage_tables.tenant_id", "storage_tables.id"],
            ondelete="CASCADE",
            name="fk_storage_record_table",
        ),
    )
    op.create_index(
        "ix_storage_records_table", "storage_records", ["tenant_id", "table_id", "created_at"]
    )
    # Equality filters (`WHERE status = 'open'`) compile to `data @> {...}`, which this serves.
    op.execute(
        "CREATE INDEX ix_storage_records_data ON storage_records USING gin (data jsonb_path_ops)"
    )
    _protect("storage_records")


def downgrade() -> None:
    for table in ("storage_records", "storage_tables", "storages"):
        op.execute(f"DROP POLICY IF EXISTS tenant_isolation_{table} ON {table}")
        op.drop_table(table)
