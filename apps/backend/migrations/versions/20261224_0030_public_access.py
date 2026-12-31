"""Public access for teams and flows: anonymous chat and inbound email only when a
workspace admin turns it on.

Revision ID: 20261224_0030
Revises: 20261224_0029
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0030"
down_revision = "20261224_0029"
branch_labels = None
depends_on = None

TABLES = ("team_configs", "workflow_configs")


def upgrade() -> None:
    for table in TABLES:
        op.add_column(
            table,
            sa.Column("public_access", sa.Boolean(), nullable=False, server_default=sa.false()),
        )


def downgrade() -> None:
    for table in TABLES:
        op.drop_column(table, "public_access")
