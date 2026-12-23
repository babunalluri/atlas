"""Flow step types: parallel agents and direct tool calls.

A workflow ("Flow" in the UI) step could target one agent or one team. Two more:

- ``agents``: several agents that run side by side in one step. They live in
  ``workflow_step_agents`` so each one keeps a version-pinned composite FK, the
  same integrity a single agent step has.
- ``tool``: one function of a tenant tool, called with stored arguments.

Revision ID: 20261223_0006
Revises: 20261223_0005
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0006"
down_revision = "20261223_0005"
branch_labels = None
depends_on = None

_OLD_CHECK = (
    "(target_type = 'agent' AND agent_config_id IS NOT NULL AND "
    "agent_version_id IS NOT NULL AND team_config_id IS NULL AND team_version_id IS NULL) "
    "OR (target_type = 'team' AND team_config_id IS NOT NULL AND "
    "team_version_id IS NOT NULL AND agent_config_id IS NULL AND agent_version_id IS NULL)"
)

_NEW_CHECK = (
    "(target_type = 'agent' AND agent_config_id IS NOT NULL AND agent_version_id IS NOT NULL "
    "AND team_config_id IS NULL AND team_version_id IS NULL "
    "AND tool_definition_id IS NULL AND tool_function IS NULL) "
    "OR (target_type = 'team' AND team_config_id IS NOT NULL AND team_version_id IS NOT NULL "
    "AND agent_config_id IS NULL AND agent_version_id IS NULL "
    "AND tool_definition_id IS NULL AND tool_function IS NULL) "
    "OR (target_type = 'agents' AND agent_config_id IS NULL AND agent_version_id IS NULL "
    "AND team_config_id IS NULL AND team_version_id IS NULL "
    "AND tool_definition_id IS NULL AND tool_function IS NULL) "
    "OR (target_type = 'tool' AND tool_definition_id IS NOT NULL AND tool_function IS NOT NULL "
    "AND agent_config_id IS NULL AND agent_version_id IS NULL "
    "AND team_config_id IS NULL AND team_version_id IS NULL)"
)


def upgrade() -> None:
    op.add_column("workflow_steps", sa.Column("tool_definition_id", sa.Uuid(), nullable=True))
    op.add_column("workflow_steps", sa.Column("tool_function", sa.String(120), nullable=True))
    op.add_column("workflow_steps", sa.Column("tool_arguments", sa.JSON(), nullable=True))
    op.create_foreign_key(
        "fk_workflow_step_tenant_tool",
        "workflow_steps",
        "tool_definitions",
        ["tenant_id", "tool_definition_id"],
        ["tenant_id", "id"],
        ondelete="RESTRICT",
    )
    op.create_index(
        "ix_workflow_steps_tenant_tool", "workflow_steps", ["tenant_id", "tool_definition_id"]
    )
    op.create_unique_constraint("uq_workflow_step_tenant_id", "workflow_steps", ["tenant_id", "id"])
    op.drop_constraint("ck_workflow_step_target", "workflow_steps", type_="check")
    op.create_check_constraint("ck_workflow_step_target", "workflow_steps", _NEW_CHECK)

    op.create_table(
        "workflow_step_agents",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("workflow_step_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("agent_config_id", sa.Uuid(), nullable=False),
        sa.Column("agent_version_id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "workflow_step_id"],
            ["workflow_steps.tenant_id", "workflow_steps.id"],
            ondelete="CASCADE",
            name="fk_workflow_step_agent_tenant_step",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "agent_config_id", "agent_version_id"],
            ["agent_versions.tenant_id", "agent_versions.agent_config_id", "agent_versions.id"],
            ondelete="RESTRICT",
            name="fk_workflow_step_agent_tenant_agent_version",
        ),
        sa.UniqueConstraint("workflow_step_id", "agent_config_id", name="uq_workflow_step_agent"),
        sa.UniqueConstraint("workflow_step_id", "position", name="uq_workflow_step_agent_position"),
    )
    op.create_index("ix_workflow_step_agents_tenant_id", "workflow_step_agents", ["tenant_id"])
    op.create_index(
        "ix_workflow_step_agents_tenant_agent",
        "workflow_step_agents",
        ["tenant_id", "agent_config_id"],
    )
    op.execute("ALTER TABLE workflow_step_agents ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE workflow_step_agents FORCE ROW LEVEL SECURITY")
    op.execute(
        """
        CREATE POLICY tenant_isolation_workflow_step_agents ON workflow_step_agents
        USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        """
    )


def downgrade() -> None:
    op.drop_table("workflow_step_agents")
    op.execute("DELETE FROM workflow_steps WHERE target_type IN ('agents', 'tool')")
    op.drop_constraint("ck_workflow_step_target", "workflow_steps", type_="check")
    op.create_check_constraint("ck_workflow_step_target", "workflow_steps", _OLD_CHECK)
    op.drop_constraint("uq_workflow_step_tenant_id", "workflow_steps", type_="unique")
    op.drop_index("ix_workflow_steps_tenant_tool", table_name="workflow_steps")
    op.drop_constraint("fk_workflow_step_tenant_tool", "workflow_steps", type_="foreignkey")
    op.drop_column("workflow_steps", "tool_arguments")
    op.drop_column("workflow_steps", "tool_function")
    op.drop_column("workflow_steps", "tool_definition_id")
