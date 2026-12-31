"""Activities: channel, status and token totals on conversations, plus run feedback.

Revision ID: 20261223_0010
Revises: 20261223_0009
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "20261223_0010"
down_revision = "20261223_0009"
branch_labels = None
depends_on = None

COUNTERS = (
    "run_count",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
    "duration_ms",
)


def upgrade() -> None:
    op.add_column(
        "conversation_sessions",
        sa.Column("channel", sa.String(24), nullable=False, server_default="chat"),
    )
    op.add_column("conversation_sessions", sa.Column("activity_status", sa.String(16)))
    op.add_column(
        "conversation_sessions",
        sa.Column("last_activity_at", sa.DateTime(timezone=True)),
    )
    op.add_column("conversation_sessions", sa.Column("first_message", sa.String(500)))
    for name in COUNTERS:
        op.add_column(
            "conversation_sessions",
            sa.Column(name, sa.BigInteger(), nullable=False, server_default="0"),
        )
    op.create_index(
        "ix_conversation_sessions_tenant_activity",
        "conversation_sessions",
        ["tenant_id", "last_activity_at"],
    )
    op.create_index(
        "ix_conversation_sessions_tenant_channel",
        "conversation_sessions",
        ["tenant_id", "channel"],
    )
    op.create_index(
        "ix_conversation_sessions_tenant_activity_status",
        "conversation_sessions",
        ["tenant_id", "activity_status"],
    )

    # Existing conversations: fill the summary from their traces.
    op.execute(
        """
        UPDATE conversation_sessions AS c
        SET run_count = s.runs,
            duration_ms = s.duration,
            last_activity_at = s.last_at,
            first_message = LEFT(s.first_message, 500),
            activity_status = CASE s.last_status
                WHEN 'running' THEN 'running'
                WHEN 'paused' THEN 'needs_input'
                WHEN 'completed' THEN 'completed'
                WHEN 'cancelled' THEN 'stopped'
                ELSE 'failed' END
        FROM (
            SELECT t.tenant_id, t.session_id,
                   COUNT(*) AS runs,
                   COALESCE(SUM(t.duration_ms), 0) AS duration,
                   MAX(t.started_at) AS last_at,
                   (ARRAY_AGG(t.input ->> 'message' ORDER BY t.started_at ASC))[1] AS first_message,
                   (ARRAY_AGG(t.status ORDER BY t.started_at DESC))[1] AS last_status
            FROM trace_records AS t
            GROUP BY t.tenant_id, t.session_id
        ) AS s
        WHERE c.tenant_id = s.tenant_id AND c.id = s.session_id
        """
    )
    op.execute(
        """
        UPDATE conversation_sessions SET channel = CASE
            WHEN external_session_id LIKE 'sla\\_%' THEN 'slack'
            WHEN external_session_id LIKE 'tel\\_%' THEN 'telegram'
            WHEN external_session_id LIKE 'wha\\_%' THEN 'whatsapp'
            WHEN external_session_id LIKE 'schedule-%' THEN 'scheduled'
            ELSE channel END
        """
    )

    op.create_table(
        "activity_feedback",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.Uuid(),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("session_id", sa.Uuid(), nullable=False),
        sa.Column("trace_id", sa.Uuid()),
        sa.Column("user_id", sa.String(255), nullable=False),
        sa.Column("rating", sa.SmallInteger(), nullable=False),
        sa.Column("comment", sa.String(2000)),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "session_id"],
            ["conversation_sessions.tenant_id", "conversation_sessions.id"],
            ondelete="CASCADE",
            name="fk_activity_feedback_session",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "trace_id"],
            ["trace_records.tenant_id", "trace_records.id"],
            ondelete="CASCADE",
            name="fk_activity_feedback_trace",
        ),
        sa.CheckConstraint("rating IN (-1, 1)", name="ck_activity_feedback_rating"),
    )
    op.create_index(
        "ix_activity_feedback_tenant_session",
        "activity_feedback",
        ["tenant_id", "session_id"],
    )
    op.create_index(
        "uq_activity_feedback_user_trace",
        "activity_feedback",
        ["tenant_id", "trace_id", "user_id"],
        unique=True,
    )
    op.execute("ALTER TABLE activity_feedback ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE activity_feedback FORCE ROW LEVEL SECURITY")
    op.execute(
        """
        CREATE POLICY tenant_isolation_activity_feedback ON activity_feedback
        USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
        """
    )


def downgrade() -> None:
    op.execute("DROP POLICY IF EXISTS tenant_isolation_activity_feedback ON activity_feedback")
    op.drop_index("uq_activity_feedback_user_trace", table_name="activity_feedback")
    op.drop_index("ix_activity_feedback_tenant_session", table_name="activity_feedback")
    op.drop_table("activity_feedback")
    op.drop_index(
        "ix_conversation_sessions_tenant_activity_status", table_name="conversation_sessions"
    )
    op.drop_index("ix_conversation_sessions_tenant_channel", table_name="conversation_sessions")
    op.drop_index("ix_conversation_sessions_tenant_activity", table_name="conversation_sessions")
    for name in (*COUNTERS, "first_message", "last_activity_at", "activity_status", "channel"):
        op.drop_column("conversation_sessions", name)
