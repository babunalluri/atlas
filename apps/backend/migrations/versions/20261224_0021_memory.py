"""Memory: shared memory groups of people, things and facts that agents and teams learn and recall.

Revision ID: 20261224_0021
Revises: 20261224_0020
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from pgvector.sqlalchemy import Vector

revision = "20261224_0021"
down_revision = "20261224_0020"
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


def _group_fk(name: str) -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        ["tenant_id", "group_id"],
        ["memory_groups.tenant_id", "memory_groups.id"],
        ondelete="CASCADE",
        name=name,
    )


TABLES = ("memory_ingests", "memory_facts", "memory_entities", "memory_groups")


def upgrade() -> None:
    op.create_table(
        "memory_groups",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("slug", sa.String(64), nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("is_default", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("settings", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "id", name="uq_memory_group_tenant_id"),
        sa.UniqueConstraint("tenant_id", "slug", name="uq_memory_group_slug"),
    )
    _protect("memory_groups")

    op.create_table(
        "memory_entities",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("group_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("name_key", sa.String(200), nullable=False),
        sa.Column("kind", sa.String(32), nullable=False, server_default="other"),
        sa.Column("summary", sa.Text(), nullable=False, server_default=""),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "id", name="uq_memory_entity_tenant_id"),
        sa.UniqueConstraint("tenant_id", "group_id", "name_key", name="uq_memory_entity_name"),
        _group_fk("fk_memory_entity_group"),
    )
    _protect("memory_entities")

    op.create_table(
        "memory_facts",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("group_id", sa.Uuid(), nullable=False),
        sa.Column("fact", sa.Text(), nullable=False),
        sa.Column("fact_key", sa.String(64), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False, server_default="other"),
        sa.Column("subject_id", sa.Uuid(), nullable=True),
        sa.Column("relation", sa.String(64), nullable=False, server_default=""),
        sa.Column("object_id", sa.Uuid(), nullable=True),
        sa.Column("scope", sa.String(16), nullable=False, server_default="shared"),
        sa.Column("owner_user_id", sa.String(255), nullable=True),
        sa.Column("origin", sa.String(16), nullable=False, server_default="admin"),
        sa.Column("source_type", sa.String(16), nullable=True),
        sa.Column("source_id", sa.Uuid(), nullable=True),
        sa.Column("source_activity_id", sa.Uuid(), nullable=True),
        sa.Column("share_status", sa.String(16), nullable=False, server_default="none"),
        sa.Column("share_note", sa.Text(), nullable=False, server_default=""),
        sa.Column("replaces_id", sa.Uuid(), nullable=True),
        sa.Column("share_requested_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("share_decided_by", sa.String(255), nullable=True),
        sa.Column("share_decided_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "valid_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column("invalid_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("invalidated_by", sa.String(255), nullable=True),
        sa.Column("embedding", Vector(1536), nullable=True),
        sa.Column("embedded_hash", sa.String(64), nullable=True),
        sa.Column("use_count", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        sa.Column("updated_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "id", name="uq_memory_fact_tenant_id"),
        _group_fk("fk_memory_fact_group"),
        sa.CheckConstraint("scope IN ('shared', 'personal')", name="ck_memory_fact_scope"),
        sa.CheckConstraint(
            "scope = 'shared' OR owner_user_id IS NOT NULL", name="ck_memory_fact_owner"
        ),
        sa.CheckConstraint("origin IN ('learned', 'admin')", name="ck_memory_fact_origin"),
        sa.CheckConstraint(
            "share_status IN ('none', 'requested', 'approved', 'rejected')",
            name="ck_memory_fact_share",
        ),
    )
    op.create_index(
        "ix_memory_facts_group", "memory_facts", ["tenant_id", "group_id", "invalid_at"]
    )
    op.create_index("ix_memory_facts_owner", "memory_facts", ["tenant_id", "owner_user_id"])
    op.create_index("ix_memory_facts_share", "memory_facts", ["tenant_id", "share_status"])
    op.create_index("ix_memory_facts_key", "memory_facts", ["tenant_id", "group_id", "fact_key"])
    op.execute(
        "CREATE INDEX ix_memory_facts_embedding_hnsw "
        "ON memory_facts USING hnsw (embedding vector_cosine_ops)"
    )
    _protect("memory_facts")

    op.create_table(
        "memory_ingests",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("group_id", sa.Uuid(), nullable=False),
        sa.Column("activity_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.String(255), nullable=False),
        sa.Column("learned_run_count", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("learned_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("facts_added", sa.Integer(), nullable=False, server_default="0"),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "group_id", "activity_id", name="uq_memory_ingest"),
        _group_fk("fk_memory_ingest_group"),
    )
    _protect("memory_ingests")


def downgrade() -> None:
    for table in TABLES:
        op.execute(f"DROP POLICY IF EXISTS tenant_isolation_{table} ON {table}")
        op.drop_table(table)
