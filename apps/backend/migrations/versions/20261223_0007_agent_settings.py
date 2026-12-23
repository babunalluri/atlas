"""Agent category and per-version settings (goal, expected output, limits, schema, learning).

Revision ID: 20261223_0007
Revises: 20261223_0006
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0007"
down_revision = "20261223_0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("agent_configs", sa.Column("category", sa.String(100), nullable=True))
    op.create_index("ix_agent_configs_tenant_category", "agent_configs", ["tenant_id", "category"])
    op.add_column("agent_versions", sa.Column("settings", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("agent_versions", "settings")
    op.drop_index("ix_agent_configs_tenant_category", table_name="agent_configs")
    op.drop_column("agent_configs", "category")
