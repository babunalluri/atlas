"""Knowledge bases: a description, who made it, and background website crawls.

Revision ID: 20261224_0018
Revises: 20261224_0017
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0018"
down_revision = "20261224_0017"
branch_labels = None
depends_on = None

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_{table} ON {table}
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""


def upgrade() -> None:
    op.add_column(
        "knowledge_bases",
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column("knowledge_bases", sa.Column("created_by", sa.String(255), nullable=True))
    op.create_table(
        "knowledge_crawls",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("knowledge_base_id", sa.Uuid(), nullable=False),
        sa.Column("start_url", sa.Text(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="queued"),
        sa.Column("max_pages", sa.Integer(), nullable=False),
        sa.Column("pages_fetched", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("pages_indexed", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("pages_unchanged", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("pages_failed", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("pages_skipped", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_url", sa.Text(), nullable=True),
        sa.Column("error", sa.String(1000), nullable=True),
        sa.Column("failures", sa.JSON(), nullable=False, server_default="[]"),
        sa.Column("created_by", sa.String(255), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("heartbeat_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "knowledge_base_id"],
            ["knowledge_bases.tenant_id", "knowledge_bases.id"],
            ondelete="CASCADE",
            name="fk_knowledge_crawl_tenant_base",
        ),
        sa.CheckConstraint(
            "status in ('queued','running','stopping','completed','stopped','failed','interrupted')",
            name="ck_knowledge_crawl_status",
        ),
    )
    op.create_index("ix_knowledge_crawls_tenant_id", "knowledge_crawls", ["tenant_id"])
    op.create_index(
        "ix_knowledge_crawls_base",
        "knowledge_crawls",
        ["tenant_id", "knowledge_base_id", "created_at"],
    )
    op.execute("ALTER TABLE knowledge_crawls ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE knowledge_crawls FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY.format(table="knowledge_crawls"))


def downgrade() -> None:
    op.drop_table("knowledge_crawls")
    op.drop_column("knowledge_bases", "created_by")
    op.drop_column("knowledge_bases", "description")
