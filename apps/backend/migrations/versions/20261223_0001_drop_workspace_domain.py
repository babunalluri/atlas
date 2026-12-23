"""Drop the workspace domain (stock broker / dental clinic) columns."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0001"
down_revision = "20260814_0001"
branch_labels = None
depends_on = None

TABLES = ("tenants", "agent_configs", "team_configs", "workflow_configs")


def upgrade() -> None:
    for table in TABLES:
        op.drop_column(table, "domain")


def downgrade() -> None:
    for table in TABLES:
        op.add_column(
            table,
            sa.Column(
                "domain",
                sa.String(length=50),
                nullable=False,
                server_default="generic",
            ),
        )
