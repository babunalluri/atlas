"""Training: examples learned from activities, their analyses, and how runs use them.

Revision ID: 20261224_0017
Revises: 20261224_0016
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from pgvector.sqlalchemy import Vector

revision = "20261224_0017"
down_revision = "20261224_0016"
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


def _created() -> sa.Column:
    return sa.Column(
        "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
    )


def _updated() -> sa.Column:
    return sa.Column(
        "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
    )


def _protect(table: str) -> None:
    op.create_index(f"ix_{table}_tenant_id", table, ["tenant_id"])
    op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY.format(table=table))


def upgrade() -> None:
    op.create_table(
        "training_settings",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("use_in_runs", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("max_examples", sa.Integer(), nullable=False, server_default="3"),
        sa.Column("updated_by", sa.String(255), nullable=False, server_default=""),
        _created(),
        _updated(),
        sa.UniqueConstraint("tenant_id", name="uq_training_settings_tenant"),
    )
    _protect("training_settings")

    op.create_table(
        "training_examples",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("target_type", sa.String(16), nullable=False),
        sa.Column("target_id", sa.Uuid(), nullable=False),
        sa.Column("source_activity_id", sa.Uuid(), nullable=True),
        sa.Column("question", sa.Text(), nullable=False),
        sa.Column("answer", sa.Text(), nullable=False),
        sa.Column("guidance", sa.Text(), nullable=False, server_default=""),
        sa.Column("status", sa.String(16), nullable=False, server_default="draft"),
        sa.Column("embedding", Vector(1536), nullable=True),
        sa.Column("embedded_hash", sa.String(64), nullable=True),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        sa.Column("approved_by", sa.String(255), nullable=True),
        sa.Column("approved_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("use_count", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
        _created(),
        _updated(),
        sa.CheckConstraint(
            "target_type IN ('agent', 'team')", name="ck_training_example_target"
        ),
        sa.CheckConstraint("status IN ('draft', 'approved')", name="ck_training_example_status"),
    )
    op.create_index(
        "ix_training_examples_target",
        "training_examples",
        ["tenant_id", "target_type", "target_id", "status"],
    )
    op.create_index(
        "ix_training_examples_activity", "training_examples", ["tenant_id", "source_activity_id"]
    )
    op.execute(
        "CREATE INDEX ix_training_examples_embedding_hnsw "
        "ON training_examples USING hnsw (embedding vector_cosine_ops)"
    )
    _protect("training_examples")

    op.create_table(
        "training_analyses",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("activity_id", sa.Uuid(), nullable=False),
        sa.Column("target_type", sa.String(16), nullable=False),
        sa.Column("target_id", sa.Uuid(), nullable=False),
        sa.Column("summary", sa.Text(), nullable=False, server_default=""),
        sa.Column("went_well", sa.JSON(), nullable=False),
        sa.Column("to_improve", sa.JSON(), nullable=False),
        sa.Column("example_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("model_id", sa.String(255), nullable=False, server_default=""),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        _created(),
    )
    op.create_index(
        "ix_training_analyses_activity",
        "training_analyses",
        ["tenant_id", "activity_id", "created_at"],
    )
    op.create_index(
        "ix_training_analyses_target",
        "training_analyses",
        ["tenant_id", "target_type", "target_id"],
    )
    _protect("training_analyses")


def downgrade() -> None:
    op.drop_table("training_analyses")
    op.drop_table("training_examples")
    op.drop_table("training_settings")
