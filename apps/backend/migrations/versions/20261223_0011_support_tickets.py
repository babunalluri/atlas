"""Support tickets: L1/L2 support roles, tickets raised against an activity, their history.

Revision ID: 20261223_0011
Revises: 20261223_0010
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0011"
down_revision = "20261223_0010"
branch_labels = None
depends_on = None

TENANT_POLICY = """
    CREATE POLICY tenant_isolation_{table} ON {table}
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
"""


def _tenant_column() -> sa.Column:
    return sa.Column(
        "tenant_id",
        sa.Uuid(),
        sa.ForeignKey("tenants.id", ondelete="CASCADE"),
        nullable=False,
    )


def _protect(table: str) -> None:
    op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
    op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
    op.execute(TENANT_POLICY.format(table=table))


def upgrade() -> None:
    # A new enum value can't be used in the transaction that adds it.
    with op.get_context().autocommit_block():
        op.execute("ALTER TYPE role ADD VALUE IF NOT EXISTS 'support_l1'")
        op.execute("ALTER TYPE role ADD VALUE IF NOT EXISTS 'support_l2'")

    op.create_table(
        "support_tickets",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("session_id", sa.Uuid(), nullable=False),
        sa.Column("requester_id", sa.String(255), nullable=False),
        sa.Column("created_by", sa.String(255), nullable=False),
        sa.Column("message", sa.String(2000)),
        sa.Column("status", sa.String(16), nullable=False, server_default="open"),
        sa.Column("level", sa.SmallInteger(), nullable=False, server_default="1"),
        sa.Column("assignee_id", sa.String(255)),
        sa.Column("escalated_by", sa.String(255)),
        sa.Column("resolution", sa.String(2000)),
        sa.Column("resolved_at", sa.DateTime(timezone=True)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "session_id"],
            ["conversation_sessions.tenant_id", "conversation_sessions.id"],
            ondelete="CASCADE",
            name="fk_support_tickets_session",
        ),
        sa.CheckConstraint(
            "status IN ('open', 'in_progress', 'escalated', 'resolved')",
            name="ck_support_tickets_status",
        ),
        sa.CheckConstraint("level IN (1, 2)", name="ck_support_tickets_level"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_support_tickets_tenant_id"),
    )
    op.create_index(
        "uq_support_tickets_number", "support_tickets", ["tenant_id", "number"], unique=True
    )
    op.create_index(
        "ix_support_tickets_tenant_status", "support_tickets", ["tenant_id", "status", "level"]
    )
    op.create_index(
        "ix_support_tickets_tenant_session", "support_tickets", ["tenant_id", "session_id"]
    )
    _protect("support_tickets")

    op.create_table(
        "support_ticket_events",
        sa.Column("id", sa.Uuid(), primary_key=True),
        _tenant_column(),
        sa.Column("ticket_id", sa.Uuid(), nullable=False),
        sa.Column("kind", sa.String(24), nullable=False),
        sa.Column("actor_id", sa.String(255), nullable=False),
        sa.Column("note", sa.String(2000)),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "ticket_id"],
            ["support_tickets.tenant_id", "support_tickets.id"],
            ondelete="CASCADE",
            name="fk_support_ticket_events_ticket",
        ),
    )
    op.create_index(
        "ix_support_ticket_events_ticket",
        "support_ticket_events",
        ["tenant_id", "ticket_id", "created_at"],
    )
    _protect("support_ticket_events")


def downgrade() -> None:
    for table in ("support_ticket_events", "support_tickets"):
        op.execute(f"DROP POLICY IF EXISTS tenant_isolation_{table} ON {table}")
    op.drop_index("ix_support_ticket_events_ticket", table_name="support_ticket_events")
    op.drop_table("support_ticket_events")
    for name in (
        "ix_support_tickets_tenant_session",
        "ix_support_tickets_tenant_status",
        "uq_support_tickets_number",
    ):
        op.drop_index(name, table_name="support_tickets")
    op.drop_table("support_tickets")
    # Postgres can't drop enum values; demote anyone holding them instead.
    op.execute(
        "UPDATE memberships SET role = 'end_user' WHERE role IN ('support_l1', 'support_l2')"
    )
