"""Platform Secrets: whether an organization's own value may replace a platform value for
platform tools.

Revision ID: 20261224_0026
Revises: 20261224_0025
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0026"
down_revision = "20261224_0025"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "platform_variables",
        sa.Column("org_override", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    op.drop_column("platform_variables", "org_override")
