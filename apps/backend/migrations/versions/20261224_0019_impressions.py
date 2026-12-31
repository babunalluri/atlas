"""Impressions: what an agent or team has learned about each person, and their facts.

Revision ID: 20261224_0019
Revises: 20261224_0018
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0019"
down_revision = "20261224_0018"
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
        "impressions",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("target_type", sa.String(16), nullable=False),
        sa.Column("target_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.String(255), nullable=False),
        sa.Column("impression", sa.Text(), nullable=False, server_default=""),
        sa.Column("feedback", sa.Text(), nullable=False, server_default=""),
        sa.Column("learned_session_id", sa.Uuid(), nullable=True),
        sa.Column("learned_run_count", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("learned_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.UniqueConstraint("tenant_id", "id", name="uq_impression_tenant_id"),
        sa.UniqueConstraint(
            "tenant_id", "target_type", "target_id", "user_id", name="uq_impression_target_user"
        ),
        sa.CheckConstraint("target_type IN ('agent', 'team')", name="ck_impression_target"),
    )
    op.create_index("ix_impressions_user", "impressions", ["tenant_id", "user_id"])
    op.create_index("ix_impressions_updated", "impressions", ["tenant_id", "updated_at"])
    _protect("impressions")

    op.create_table(
        "impression_facts",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("impression_id", sa.Uuid(), nullable=False),
        sa.Column("fact", sa.Text(), nullable=False),
        sa.Column("origin", sa.String(16), nullable=False, server_default="learned"),
        sa.Column("source_activity_id", sa.Uuid(), nullable=True),
        sa.Column("created_by", sa.String(255), nullable=False, server_default=""),
        *_timestamps(),
        sa.ForeignKeyConstraint(
            ["tenant_id", "impression_id"],
            ["impressions.tenant_id", "impressions.id"],
            ondelete="CASCADE",
            name="fk_impression_fact_impression",
        ),
        sa.CheckConstraint("origin IN ('learned', 'manual')", name="ck_impression_fact_origin"),
    )
    op.create_index(
        "ix_impression_facts_impression", "impression_facts", ["tenant_id", "impression_id"]
    )
    _protect("impression_facts")


def downgrade() -> None:
    for table in ("impression_facts", "impressions"):
        op.execute(f"DROP POLICY IF EXISTS tenant_isolation_{table} ON {table}")
        op.drop_table(table)
