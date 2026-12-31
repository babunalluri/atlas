"""Tool category, for grouping and filtering tools.

Revision ID: 20261223_0008
Revises: 20261223_0007
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0008"
down_revision = "20261223_0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("tool_definitions", sa.Column("category", sa.String(100), nullable=True))
    op.create_index(
        "ix_tool_definitions_tenant_category", "tool_definitions", ["tenant_id", "category"]
    )


def downgrade() -> None:
    op.drop_index("ix_tool_definitions_tenant_category", table_name="tool_definitions")
    op.drop_column("tool_definitions", "category")
