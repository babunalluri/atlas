"""Let wings expose tools as members, beside teams and workflows.

Revision ID: 20261223_0004
Revises: 20261223_0003
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0004"
down_revision = "20261223_0003"
branch_labels = None
depends_on = None

OLD_CHECK = (
    "(target_type = 'team' AND team_config_id IS NOT NULL "
    "AND workflow_config_id IS NULL) OR "
    "(target_type = 'workflow' AND workflow_config_id IS NOT NULL "
    "AND team_config_id IS NULL)"
)
NEW_CHECK = (
    "(target_type = 'team' AND team_config_id IS NOT NULL "
    "AND workflow_config_id IS NULL AND tool_definition_id IS NULL) OR "
    "(target_type = 'workflow' AND workflow_config_id IS NOT NULL "
    "AND team_config_id IS NULL AND tool_definition_id IS NULL) OR "
    "(target_type = 'tool' AND tool_definition_id IS NOT NULL "
    "AND team_config_id IS NULL AND workflow_config_id IS NULL)"
)


def upgrade() -> None:
    op.add_column("wing_members", sa.Column("tool_definition_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_wing_member_tenant_tool",
        "wing_members",
        "tool_definitions",
        ["tenant_id", "tool_definition_id"],
        ["tenant_id", "id"],
        ondelete="CASCADE",
    )
    op.drop_constraint("ck_wing_member_target", "wing_members", type_="check")
    op.create_check_constraint("ck_wing_member_target", "wing_members", NEW_CHECK)
    op.create_unique_constraint(
        "uq_wing_member_tool", "wing_members", ["wing_id", "tool_definition_id"]
    )
    op.create_index(
        "ix_wing_members_tenant_tool", "wing_members", ["tenant_id", "tool_definition_id"]
    )


def downgrade() -> None:
    op.execute("DELETE FROM wing_members WHERE target_type = 'tool'")
    op.drop_index("ix_wing_members_tenant_tool", table_name="wing_members")
    op.drop_constraint("uq_wing_member_tool", "wing_members", type_="unique")
    op.drop_constraint("ck_wing_member_target", "wing_members", type_="check")
    op.create_check_constraint("ck_wing_member_target", "wing_members", OLD_CHECK)
    op.drop_constraint("fk_wing_member_tenant_tool", "wing_members", type_="foreignkey")
    op.drop_column("wing_members", "tool_definition_id")
