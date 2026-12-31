"""Users: the builder role, and each member's department and designation.

Revision ID: 20261224_0022
Revises: 20261224_0021
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261224_0022"
down_revision = "20261224_0021"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A new enum value can't be used in the transaction that adds it.
    with op.get_context().autocommit_block():
        op.execute("ALTER TYPE role ADD VALUE IF NOT EXISTS 'builder'")

    op.add_column("memberships", sa.Column("department_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_memberships_department",
        "memberships",
        "departments",
        ["department_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "ix_memberships_tenant_department", "memberships", ["tenant_id", "department_id"]
    )
    op.add_column(
        "memberships",
        sa.Column("designation", sa.String(120), nullable=False, server_default=""),
    )


def downgrade() -> None:
    op.drop_column("memberships", "designation")
    op.drop_index("ix_memberships_tenant_department", table_name="memberships")
    op.drop_constraint("fk_memberships_department", "memberships", type_="foreignkey")
    op.drop_column("memberships", "department_id")
    # Postgres can't drop enum values; builders become members instead.
    op.execute("UPDATE memberships SET role = 'end_user' WHERE role = 'builder'")
