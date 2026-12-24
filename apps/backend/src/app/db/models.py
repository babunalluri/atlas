import enum
import uuid
from datetime import datetime
from typing import Any

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Enum,
    Float,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    Numeric,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    false,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.sql import func


class Base(DeclarativeBase):
    pass


class Role(enum.StrEnum):
    platform_admin = "platform_admin"
    tenant_admin = "tenant_admin"
    end_user = "end_user"
    # Support desk: L1 claims and escalates tickets, L2 handles escalated ones.
    # Neither can administer the workspace; they see an activity only through a ticket.
    support_l1 = "support_l1"
    support_l2 = "support_l2"
    # Builds the AI workspace (wings, teams, flows, agents, tools, LLMs, knowledge,
    # storages, credentials) but can't manage people, billing, alerts or keys.
    builder = "builder"


SUPPORT_ROLES = frozenset({Role.support_l1, Role.support_l2})
# Every signed-in workspace member; support users keep their end-user access.
MEMBER_ROLES = (
    Role.platform_admin,
    Role.tenant_admin,
    Role.end_user,
    Role.support_l1,
    Role.support_l2,
    Role.builder,
)
# May build the AI workspace: admins and builders.
BUILD_ROLES = (Role.platform_admin, Role.tenant_admin, Role.builder)


class AgentStatus(enum.StrEnum):
    draft = "draft"
    published = "published"
    archived = "archived"


class ApprovalStatus(enum.StrEnum):
    pending = "pending"
    approved = "approved"
    rejected = "rejected"
    executed = "executed"


class TimestampMixin:
    # The database sets both timestamps. Read them back in the same INSERT or UPDATE
    # (RETURNING), so a row returned after an update never holds an expired updated_at:
    # loading that lazily would fail (MissingGreenlet) under the async session.
    __mapper_args__ = {"eager_defaults": True}

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class TenantScoped:
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True
    )


class Tenant(Base, TimestampMixin):
    __tablename__ = "tenants"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    auth_org_id: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    slug: Mapped[str] = mapped_column(String(100), unique=True, nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    branding: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    timezone: Mapped[str] = mapped_column(String(100), default="UTC", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    # User Signup: people from these email domains may join through Google or Microsoft
    # sign-in, with this role. Off by default; only platform admins change it.
    signup_enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    signup_domains: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    signup_role: Mapped[Role] = mapped_column(
        Enum(Role), default=Role.end_user, nullable=False
    )
    # Features a platform admin turned off for this organization (see app.organizations.features).
    features: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)


class TenantMcpSettings(Base, TenantScoped, TimestampMixin):
    __tablename__ = "tenant_mcp_settings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        UniqueConstraint("tenant_id", name="uq_tenant_mcp_settings_tenant"),
    )


class Membership(Base, TenantScoped, TimestampMixin):
    __tablename__ = "memberships"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    display_name: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    email: Mapped[str | None] = mapped_column(String(320))
    phone: Mapped[str | None] = mapped_column(String(40))
    timezone: Mapped[str] = mapped_column(String(100), default="UTC", nullable=False)
    role: Mapped[Role] = mapped_column(Enum(Role), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    # Where the person sits in the business (departments are shared with wings).
    department_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("departments.id", ondelete="SET NULL"), nullable=True
    )
    designation: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    __table_args__ = (Index("uq_membership_tenant_user", "tenant_id", "user_id", unique=True),)


class AgentConfig(Base, TenantScoped, TimestampMixin):
    __tablename__ = "agent_configs"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(String(100), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    category: Mapped[str | None] = mapped_column(String(100))
    published_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    __table_args__ = (
        Index("uq_agent_tenant_slug", "tenant_id", "slug", unique=True),
        Index("ix_agent_configs_tenant_category", "tenant_id", "category"),
        UniqueConstraint("tenant_id", "id", name="uq_agent_config_tenant_id"),
    )


class AgentVersion(Base, TenantScoped, TimestampMixin):
    __tablename__ = "agent_versions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    agent_config_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("agent_configs.id", ondelete="CASCADE"), nullable=False, index=True
    )
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[AgentStatus] = mapped_column(Enum(AgentStatus), default=AgentStatus.draft)
    instructions: Mapped[str] = mapped_column(Text, nullable=False)
    model_id: Mapped[str] = mapped_column(String(255), nullable=False)
    temperature: Mapped[float] = mapped_column(Float, default=0.2, nullable=False)
    memory_mode: Mapped[str] = mapped_column(String(32), default="session", nullable=False)
    team_config: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    # Goal, expected output, tool call limit, output schema, learning (app.agents.settings).
    settings: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        Index("uq_agent_version", "tenant_id", "agent_config_id", "version", unique=True),
        UniqueConstraint(
            "tenant_id", "agent_config_id", "id", name="uq_agent_version_tenant_config_id"
        ),
    )


class TeamConfig(Base, TenantScoped, TimestampMixin):
    __tablename__ = "team_configs"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(String(100), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    published_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    # Anyone with the link may chat with it (public chat page, embed, inbound
    # email). Off unless a workspace admin turns it on.
    public_access: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    __table_args__ = (
        Index("uq_team_tenant_slug", "tenant_id", "slug", unique=True),
        UniqueConstraint("tenant_id", "id", name="uq_team_config_tenant_id"),
    )


class TeamAssignment(Base, TenantScoped, TimestampMixin):
    """Grants one tenant user access to a published team."""

    __tablename__ = "team_assignments"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    team_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    assigned_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id"],
            ["team_configs.tenant_id", "team_configs.id"],
            ondelete="CASCADE",
            name="fk_team_assignment_tenant_config",
        ),
        UniqueConstraint(
            "tenant_id",
            "team_config_id",
            "user_id",
            name="uq_team_assignment_tenant_team_user",
        ),
    )


class TeamVersion(Base, TenantScoped, TimestampMixin):
    __tablename__ = "team_versions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    team_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[AgentStatus] = mapped_column(Enum(AgentStatus), default=AgentStatus.draft)
    instructions: Mapped[str] = mapped_column(Text, nullable=False)
    mode: Mapped[str] = mapped_column(String(32), default="coordinate", nullable=False)
    model_id: Mapped[str] = mapped_column(String(255), nullable=False)
    temperature: Mapped[float] = mapped_column(Float, default=0.2, nullable=False)
    # Task settings (expected output, planning, time context, suggestive
    # actions, ...); see app.teams.settings.TeamSettings. None means defaults.
    settings: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id"],
            ["team_configs.tenant_id", "team_configs.id"],
            ondelete="CASCADE",
            name="fk_team_version_tenant_config",
        ),
        Index("uq_team_version", "tenant_id", "team_config_id", "version", unique=True),
        UniqueConstraint(
            "tenant_id", "team_config_id", "id", name="uq_team_version_tenant_config_id"
        ),
    )


class TeamTemplate(Base, TenantScoped, TimestampMixin):
    """A reusable starting point for new teams, saved from an existing team."""

    __tablename__ = "team_templates"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    category: Mapped[str | None] = mapped_column(String(100))
    # instructions, mode, model_id, temperature, settings, member_config_ids, tools
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_team_template_tenant_id"),
        Index("ix_team_templates_tenant_name", "tenant_id", "name"),
    )


class TeamMember(Base, TenantScoped, TimestampMixin):
    __tablename__ = "team_members"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    team_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    team_version_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    agent_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    agent_version_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id", "team_version_id"],
            ["team_versions.tenant_id", "team_versions.team_config_id", "team_versions.id"],
            ondelete="CASCADE",
            name="fk_team_member_tenant_team_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "agent_config_id", "agent_version_id"],
            ["agent_versions.tenant_id", "agent_versions.agent_config_id", "agent_versions.id"],
            ondelete="RESTRICT",
            name="fk_team_member_tenant_agent_version",
        ),
        Index("uq_team_member_position", "team_version_id", "position", unique=True),
        Index("ix_team_members_tenant_agent", "tenant_id", "agent_config_id"),
    )


class WorkflowConfig(Base, TenantScoped, TimestampMixin):
    __tablename__ = "workflow_configs"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(String(100), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    published_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    # Anyone with the link may chat with it (public chat page, embed, inbound
    # email). Off unless a workspace admin turns it on.
    public_access: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    __table_args__ = (
        Index("uq_workflow_tenant_slug", "tenant_id", "slug", unique=True),
        UniqueConstraint("tenant_id", "id", name="uq_workflow_config_tenant_id"),
    )


class WorkflowAssignment(Base, TenantScoped, TimestampMixin):
    """Grants one tenant user access to a published workflow."""

    __tablename__ = "workflow_assignments"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    workflow_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    assigned_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id"],
            ["workflow_configs.tenant_id", "workflow_configs.id"],
            ondelete="CASCADE",
            name="fk_workflow_assignment_tenant_config",
        ),
        UniqueConstraint(
            "tenant_id",
            "workflow_config_id",
            "user_id",
            name="uq_workflow_assignment_tenant_workflow_user",
        ),
    )


class WorkflowVersion(Base, TenantScoped, TimestampMixin):
    __tablename__ = "workflow_versions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    workflow_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[AgentStatus] = mapped_column(Enum(AgentStatus), default=AgentStatus.draft)
    mode: Mapped[str] = mapped_column(String(32), default="sequential", nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id"],
            ["workflow_configs.tenant_id", "workflow_configs.id"],
            ondelete="CASCADE",
            name="fk_workflow_version_tenant_config",
        ),
        Index(
            "uq_workflow_version",
            "tenant_id",
            "workflow_config_id",
            "version",
            unique=True,
        ),
        UniqueConstraint(
            "tenant_id",
            "workflow_config_id",
            "id",
            name="uq_workflow_version_tenant_config_id",
        ),
    )


class WorkflowStep(Base, TenantScoped, TimestampMixin):
    __tablename__ = "workflow_steps"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    workflow_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    workflow_version_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    agent_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    agent_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    team_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    team_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    tool_definition_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    tool_function: Mapped[str | None] = mapped_column(String(120))
    tool_arguments: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    condition_expression: Mapped[str | None] = mapped_column(String(1000))
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id", "workflow_version_id"],
            [
                "workflow_versions.tenant_id",
                "workflow_versions.workflow_config_id",
                "workflow_versions.id",
            ],
            ondelete="CASCADE",
            name="fk_workflow_step_tenant_workflow_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "agent_config_id", "agent_version_id"],
            ["agent_versions.tenant_id", "agent_versions.agent_config_id", "agent_versions.id"],
            ondelete="RESTRICT",
            name="fk_workflow_step_tenant_agent_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id", "team_version_id"],
            ["team_versions.tenant_id", "team_versions.team_config_id", "team_versions.id"],
            ondelete="RESTRICT",
            name="fk_workflow_step_tenant_team_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "tool_definition_id"],
            ["tool_definitions.tenant_id", "tool_definitions.id"],
            ondelete="RESTRICT",
            name="fk_workflow_step_tenant_tool",
        ),
        CheckConstraint(
            "(target_type = 'agent' AND agent_config_id IS NOT NULL "
            "AND agent_version_id IS NOT NULL "
            "AND team_config_id IS NULL AND team_version_id IS NULL "
            "AND tool_definition_id IS NULL AND tool_function IS NULL) "
            "OR (target_type = 'team' AND team_config_id IS NOT NULL "
            "AND team_version_id IS NOT NULL "
            "AND agent_config_id IS NULL AND agent_version_id IS NULL "
            "AND tool_definition_id IS NULL AND tool_function IS NULL) "
            "OR (target_type = 'agents' AND agent_config_id IS NULL AND agent_version_id IS NULL "
            "AND team_config_id IS NULL AND team_version_id IS NULL "
            "AND tool_definition_id IS NULL AND tool_function IS NULL) "
            "OR (target_type = 'tool' AND tool_definition_id IS NOT NULL "
            "AND tool_function IS NOT NULL "
            "AND agent_config_id IS NULL AND agent_version_id IS NULL "
            "AND team_config_id IS NULL AND team_version_id IS NULL)",
            name="ck_workflow_step_target",
        ),
        UniqueConstraint("tenant_id", "id", name="uq_workflow_step_tenant_id"),
        Index("ix_workflow_steps_tenant_tool", "tenant_id", "tool_definition_id"),
        Index("uq_workflow_step_position", "workflow_version_id", "position", unique=True),
    )



class WorkflowStepAgent(Base, TenantScoped, TimestampMixin):
    """One agent of a parallel-agents flow step, pinned to a version."""

    __tablename__ = "workflow_step_agents"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    workflow_step_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    agent_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    agent_version_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "workflow_step_id"],
            ["workflow_steps.tenant_id", "workflow_steps.id"],
            ondelete="CASCADE",
            name="fk_workflow_step_agent_tenant_step",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "agent_config_id", "agent_version_id"],
            ["agent_versions.tenant_id", "agent_versions.agent_config_id", "agent_versions.id"],
            ondelete="RESTRICT",
            name="fk_workflow_step_agent_tenant_agent_version",
        ),
        UniqueConstraint("workflow_step_id", "agent_config_id", name="uq_workflow_step_agent"),
        UniqueConstraint(
            "workflow_step_id", "position", name="uq_workflow_step_agent_position"
        ),
        Index("ix_workflow_step_agents_tenant_agent", "tenant_id", "agent_config_id"),
    )

class WingStatus(enum.StrEnum):
    draft = "draft"
    active = "active"
    inactive = "inactive"


class Department(Base, TenantScoped, TimestampMixin):
    """A business department that wings can belong to."""

    __tablename__ = "departments"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    __table_args__ = (
        UniqueConstraint("tenant_id", "name", name="uq_department_tenant_name"),
        UniqueConstraint("tenant_id", "id", name="uq_department_tenant_id"),
    )


class Wing(Base, TenantScoped, TimestampMixin):
    """A role in the business (e.g. Collections Officer) that sits above teams.

    A wing groups the teams and workflows that do its work. Assigning a user to
    an active wing grants them every published team and workflow in it.
    """

    __tablename__ = "wings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(String(100), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    designation: Mapped[str] = mapped_column(Text, nullable=False, default="")
    intro: Mapped[str] = mapped_column(Text, nullable=False, default="")
    department_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("departments.id", ondelete="SET NULL"), nullable=True
    )
    category: Mapped[str | None] = mapped_column(String(100))
    avatar_url: Mapped[str | None] = mapped_column(String(1000))
    status: Mapped[WingStatus] = mapped_column(
        Enum(WingStatus), default=WingStatus.draft, nullable=False
    )
    kpis: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        Index("uq_wing_tenant_slug", "tenant_id", "slug", unique=True),
        UniqueConstraint("tenant_id", "id", name="uq_wing_tenant_id"),
    )


WING_MEMBER_TARGET_CHECK = (
    "(target_type = 'team' AND team_config_id IS NOT NULL "
    "AND workflow_config_id IS NULL AND tool_definition_id IS NULL) OR "
    "(target_type = 'workflow' AND workflow_config_id IS NOT NULL "
    "AND team_config_id IS NULL AND tool_definition_id IS NULL) OR "
    "(target_type = 'tool' AND tool_definition_id IS NOT NULL "
    "AND team_config_id IS NULL AND workflow_config_id IS NULL)"
)


class WingMember(Base, TenantScoped, TimestampMixin):
    """One team, workflow or tool that a wing exposes (Command calls these tasks)."""

    __tablename__ = "wing_members"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    wing_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    team_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    workflow_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    tool_definition_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "wing_id"],
            ["wings.tenant_id", "wings.id"],
            ondelete="CASCADE",
            name="fk_wing_member_tenant_wing",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "tool_definition_id"],
            ["tool_definitions.tenant_id", "tool_definitions.id"],
            ondelete="CASCADE",
            name="fk_wing_member_tenant_tool",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id"],
            ["team_configs.tenant_id", "team_configs.id"],
            ondelete="CASCADE",
            name="fk_wing_member_tenant_team",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id"],
            ["workflow_configs.tenant_id", "workflow_configs.id"],
            ondelete="CASCADE",
            name="fk_wing_member_tenant_workflow",
        ),
        CheckConstraint(WING_MEMBER_TARGET_CHECK, name="ck_wing_member_target"),
        UniqueConstraint("wing_id", "team_config_id", name="uq_wing_member_team"),
        UniqueConstraint("wing_id", "workflow_config_id", name="uq_wing_member_workflow"),
        UniqueConstraint("wing_id", "tool_definition_id", name="uq_wing_member_tool"),
        Index("ix_wing_members_tenant_team", "tenant_id", "team_config_id"),
        Index("ix_wing_members_tenant_workflow", "tenant_id", "workflow_config_id"),
        Index("ix_wing_members_tenant_tool", "tenant_id", "tool_definition_id"),
    )


class WingAssignment(Base, TenantScoped, TimestampMixin):
    """Grants one tenant user a wing (and so its teams and workflows)."""

    __tablename__ = "wing_assignments"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    wing_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    assigned_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "wing_id"],
            ["wings.tenant_id", "wings.id"],
            ondelete="CASCADE",
            name="fk_wing_assignment_tenant_wing",
        ),
        UniqueConstraint(
            "tenant_id", "wing_id", "user_id", name="uq_wing_assignment_tenant_wing_user"
        ),
    )


class WingDashboard(Base, TenantScoped, TimestampMixin):
    """A custom HTML/JS (React-capable) tab shown on a wing's workspace.

    The HTML runs in a sandboxed iframe with an opaque origin. It reaches
    teams, agents and tools only through the host bridge, limited to
    ``allowed_targets``.
    """

    __tablename__ = "wing_dashboards"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    wing_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    icon: Mapped[str] = mapped_column(String(40), nullable=False, default="dashboard")
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    html: Mapped[str] = mapped_column(Text, nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    allowed_targets: Mapped[list[dict[str, str]]] = mapped_column(
        JSON, default=list, nullable=False
    )
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "wing_id"],
            ["wings.tenant_id", "wings.id"],
            ondelete="CASCADE",
            name="fk_wing_dashboard_tenant_wing",
        ),
        UniqueConstraint("tenant_id", "id", name="uq_wing_dashboard_tenant_id"),
    )


class WingDashboardVersion(Base, TenantScoped):
    """Immutable snapshot written on every dashboard save."""

    __tablename__ = "wing_dashboard_versions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    dashboard_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    icon: Mapped[str] = mapped_column(String(40), nullable=False)
    html: Mapped[str] = mapped_column(Text, nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    allowed_targets: Mapped[list[dict[str, str]]] = mapped_column(
        JSON, default=list, nullable=False
    )
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "dashboard_id"],
            ["wing_dashboards.tenant_id", "wing_dashboards.id"],
            ondelete="CASCADE",
            name="fk_wing_dashboard_version_tenant_dashboard",
        ),
        UniqueConstraint(
            "tenant_id", "dashboard_id", "version", name="uq_wing_dashboard_version"
        ),
    )


class AgentToolBinding(Base, TenantScoped, TimestampMixin):
    __tablename__ = "agent_tool_bindings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    agent_version_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("agent_versions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    tool_key: Mapped[str | None] = mapped_column(String(100), nullable=True)
    tool_definition_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    credential_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "tool_definition_id"],
            ["tool_definitions.tenant_id", "tool_definitions.id"],
            ondelete="RESTRICT",
            name="fk_tool_binding_tenant_definition",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "credential_id"],
            ["tenant_credentials.tenant_id", "tenant_credentials.id"],
            ondelete="SET NULL",
            name="fk_tool_binding_tenant_credential",
        ),
        CheckConstraint(
            "(tool_key IS NOT NULL) <> (tool_definition_id IS NOT NULL)",
            name="ck_tool_binding_source",
        ),
        Index("ix_agent_tool_bindings_tenant_definition", "tenant_id", "tool_definition_id"),
    )


class TeamToolBinding(Base, TenantScoped, TimestampMixin):
    """Team-leader tool attachments (Agno Team.tools), versioned with TeamVersion."""

    __tablename__ = "team_tool_bindings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    team_version_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("team_versions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    tool_key: Mapped[str | None] = mapped_column(String(100), nullable=True)
    tool_definition_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    credential_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "tool_definition_id"],
            ["tool_definitions.tenant_id", "tool_definitions.id"],
            ondelete="RESTRICT",
            name="fk_team_tool_binding_tenant_definition",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "credential_id"],
            ["tenant_credentials.tenant_id", "tenant_credentials.id"],
            ondelete="SET NULL",
            name="fk_team_tool_binding_tenant_credential",
        ),
        CheckConstraint(
            "(tool_key IS NOT NULL) <> (tool_definition_id IS NOT NULL)",
            name="ck_team_tool_binding_source",
        ),
        Index("ix_team_tool_bindings_tenant_definition", "tenant_id", "tool_definition_id"),
    )


class ToolDefinition(Base, TenantScoped, TimestampMixin):
    __tablename__ = "tool_definitions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    slug: Mapped[str] = mapped_column(String(100), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    category: Mapped[str | None] = mapped_column(String(100), nullable=True)
    kind: Mapped[str] = mapped_column(String(32), nullable=False)
    http_method: Mapped[str | None] = mapped_column(String(10), nullable=True)
    base_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    path: Mapped[str | None] = mapped_column(Text, nullable=True)
    request_schema: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    response_description: Mapped[str | None] = mapped_column(Text)
    response_schema: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    headers: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    credential_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    approval_required: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    connection_status: Mapped[str] = mapped_column(
        String(32), default="unvalidated", nullable=False
    )
    last_validated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_validation_error: Mapped[str | None] = mapped_column(String(500))
    published_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    __table_args__ = (
        Index("uq_tool_definition_tenant_slug", "tenant_id", "slug", unique=True),
        Index("ix_tool_definitions_tenant_kind_active", "tenant_id", "kind", "active"),
        Index("ix_tool_definitions_tenant_category", "tenant_id", "category"),
        UniqueConstraint("tenant_id", "id", name="uq_tool_definition_tenant_id"),
        ForeignKeyConstraint(
            ["tenant_id", "credential_id"],
            ["tenant_credentials.tenant_id", "tenant_credentials.id"],
            ondelete="SET NULL",
            name="fk_tool_definition_tenant_credential",
        ),
    )


class ToolDefinitionVersion(Base, TenantScoped, TimestampMixin):
    """Immutable draft/published versions of sandboxed tenant Python tools."""

    __tablename__ = "tool_definition_versions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    tool_definition_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="draft", nullable=False)
    source_code: Mapped[str] = mapped_column(Text, nullable=False)
    dependencies: Mapped[list[Any]] = mapped_column(JSON, default=list, nullable=False)
    capabilities: Mapped[list[Any]] = mapped_column(JSON, default=list, nullable=False)
    settings: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    entry_module: Mapped[str] = mapped_column(String(100), default="tool", nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "tool_definition_id"],
            ["tool_definitions.tenant_id", "tool_definitions.id"],
            ondelete="CASCADE",
            name="fk_tool_definition_version_tenant_config",
        ),
        UniqueConstraint(
            "tenant_id",
            "tool_definition_id",
            "version",
            name="uq_tool_definition_version",
        ),
        UniqueConstraint(
            "tenant_id",
            "tool_definition_id",
            "id",
            name="uq_tool_definition_version_tenant_config_id",
        ),
    )


class PlatformPythonPackage(Base, TimestampMixin):
    """Platform-admin allowlist of packages installable in sandbox images."""

    __tablename__ = "platform_python_packages"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(100), nullable=False, index=True)
    version: Mapped[str] = mapped_column(String(64), nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False, index=True)
    __table_args__ = (
        UniqueConstraint("name", "version", name="uq_platform_python_package_name_version"),
    )


class KnowledgeBase(Base, TenantScoped, TimestampMixin):
    __tablename__ = "knowledge_bases"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_by: Mapped[str | None] = mapped_column(String(255))
    __table_args__ = (UniqueConstraint("tenant_id", "id", name="uq_knowledge_base_tenant_id"),)


class KnowledgeCrawl(Base, TenantScoped, TimestampMixin):
    """A website crawl that adds a site's pages to a knowledge base, in the background."""

    __tablename__ = "knowledge_crawls"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    knowledge_base_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    start_url: Mapped[str] = mapped_column(Text, nullable=False)
    # queued, running, stopping, completed, stopped, failed, interrupted
    status: Mapped[str] = mapped_column(String(20), default="queued", nullable=False)
    max_pages: Mapped[int] = mapped_column(Integer, nullable=False)
    pages_fetched: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    pages_indexed: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    pages_unchanged: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    pages_failed: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    pages_skipped: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    last_url: Mapped[str | None] = mapped_column(Text)
    error: Mapped[str | None] = mapped_column(String(1000))
    failures: Mapped[list[dict[str, str]]] = mapped_column(JSON, default=list, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "knowledge_base_id"],
            ["knowledge_bases.tenant_id", "knowledge_bases.id"],
            ondelete="CASCADE",
            name="fk_knowledge_crawl_tenant_base",
        ),
        CheckConstraint(
            "status in ('queued','running','stopping','completed','stopped','failed',"
            "'interrupted')",
            name="ck_knowledge_crawl_status",
        ),
        Index("ix_knowledge_crawls_base", "tenant_id", "knowledge_base_id", "created_at"),
    )


class KnowledgeSource(Base, TenantScoped, TimestampMixin):
    __tablename__ = "knowledge_sources"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    knowledge_base_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_bases.id", ondelete="CASCADE"), nullable=False, index=True
    )
    kind: Mapped[str] = mapped_column(String(50), nullable=False)
    uri: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="pending", nullable=False)
    metadata_: Mapped[dict[str, Any]] = mapped_column("metadata", JSON, default=dict)
    content_hash: Mapped[str | None] = mapped_column(String(64))
    embedding_model: Mapped[str | None] = mapped_column(String(255))
    chunk_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    error_message: Mapped[str | None] = mapped_column(String(1000))
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "knowledge_base_id"],
            ["knowledge_bases.tenant_id", "knowledge_bases.id"],
            ondelete="CASCADE",
            name="fk_knowledge_source_tenant_base",
        ),
        UniqueConstraint("tenant_id", "id", name="uq_knowledge_source_tenant_id"),
        Index(
            "uq_knowledge_source_content",
            "tenant_id",
            "knowledge_base_id",
            "content_hash",
            unique=True,
        ),
    )


class KnowledgeChunk(Base, TenantScoped, TimestampMixin):
    __tablename__ = "knowledge_chunks"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    knowledge_base_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_bases.id", ondelete="CASCADE"), nullable=False, index=True
    )
    source_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("knowledge_sources.id", ondelete="CASCADE"), nullable=False
    )
    content: Mapped[str] = mapped_column(Text, nullable=False)
    embedding: Mapped[list[float] | None] = mapped_column(Vector(1536))
    metadata_: Mapped[dict[str, Any]] = mapped_column("metadata", JSON, default=dict)
    content_hash: Mapped[str | None] = mapped_column(String(64))
    token_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "knowledge_base_id"],
            ["knowledge_bases.tenant_id", "knowledge_bases.id"],
            ondelete="CASCADE",
            name="fk_knowledge_chunk_tenant_base",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "source_id"],
            ["knowledge_sources.tenant_id", "knowledge_sources.id"],
            ondelete="CASCADE",
            name="fk_knowledge_chunk_tenant_source",
        ),
        Index(
            "uq_knowledge_chunk_content",
            "tenant_id",
            "source_id",
            "content_hash",
            unique=True,
        ),
        Index(
            "ix_knowledge_chunks_embedding_hnsw",
            "embedding",
            postgresql_using="hnsw",
            postgresql_ops={"embedding": "vector_cosine_ops"},
        ),
    )


class TenantCredential(Base, TenantScoped, TimestampMixin):
    __tablename__ = "tenant_credentials"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    provider: Mapped[str] = mapped_column(String(100), nullable=False)
    encrypted_value: Mapped[str] = mapped_column(Text, nullable=False)
    key_version: Mapped[str] = mapped_column(String(32), default="local-v1", nullable=False)
    __table_args__ = (UniqueConstraint("tenant_id", "id", name="uq_tenant_credential_tenant_id"),)



class TenantLLM(Base, TenantScoped, TimestampMixin):
    """A model this workspace registered: provider, model name, key, costs and defaults.

    Agents and teams refer to one as ``llm:<id>``. The API key is encrypted the
    same way as tenant credentials and is never returned.
    """

    __tablename__ = "tenant_llms"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    nickname: Mapped[str] = mapped_column(String(120), nullable=False)
    provider: Mapped[str] = mapped_column(String(32), nullable=False)
    model_name: Mapped[str] = mapped_column(String(255), nullable=False)
    base_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    encrypted_api_key: Mapped[str | None] = mapped_column(Text, nullable=True)
    key_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    extra_config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    input_cost_per_million: Mapped[float | None] = mapped_column(
        Numeric(12, 4, asdecimal=False), nullable=True
    )
    output_cost_per_million: Mapped[float | None] = mapped_column(
        Numeric(12, 4, asdecimal=False), nullable=True
    )
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_lite_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    last_tested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_test_ok: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    last_test_error: Mapped[str | None] = mapped_column(String(500), nullable=True)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_tenant_llm_tenant_id"),
        UniqueConstraint("tenant_id", "nickname", name="uq_tenant_llm_nickname"),
        Index(
            "uq_tenant_llm_default",
            "tenant_id",
            unique=True,
            postgresql_where=text("is_default"),
            sqlite_where=text("is_default = 1"),
        ),
        Index(
            "uq_tenant_llm_lite_default",
            "tenant_id",
            unique=True,
            postgresql_where=text("is_lite_default"),
            sqlite_where=text("is_lite_default = 1"),
        ),
    )

class UserVaultEntry(Base, TenantScoped, TimestampMixin):
    """Per-authenticated-user secrets and variables for tool injection."""

    __tablename__ = "user_vault_entries"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    encrypted_value: Mapped[str] = mapped_column(Text, nullable=False)
    key_version: Mapped[str] = mapped_column(String(32), default="local-v1", nullable=False)
    __table_args__ = (
        CheckConstraint("kind IN ('secret', 'variable')", name="ck_user_vault_kind"),
        UniqueConstraint(
            "tenant_id",
            "user_id",
            "name",
            name="uq_user_vault_tenant_user_name",
        ),
        UniqueConstraint("tenant_id", "id", name="uq_user_vault_tenant_id"),
        Index("ix_user_vault_entries_user", "tenant_id", "user_id"),
    )


class OrgVariable(Base, TenantScoped, TimestampMixin):
    """An org's secret or variable, read by its Python tools as ``self.pv[name]``.

    Secrets are encrypted and never returned; variables are plain and shown.
    """

    __tablename__ = "org_variables"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    value: Mapped[str | None] = mapped_column(Text)
    encrypted_value: Mapped[str | None] = mapped_column(Text)
    key_version: Mapped[str | None] = mapped_column(String(32))
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        CheckConstraint("kind IN ('secret', 'variable')", name="ck_org_variables_kind"),
        CheckConstraint(
            "(kind = 'secret' AND encrypted_value IS NOT NULL AND value IS NULL)"
            " OR (kind = 'variable' AND value IS NOT NULL AND encrypted_value IS NULL)",
            name="ck_org_variables_value",
        ),
        UniqueConstraint("tenant_id", "name", name="uq_org_variables_tenant_name"),
    )


class PlatformVariable(Base, TimestampMixin):
    """A secret or variable the platform shares with every org.

    ``exposure`` says which tools receive it: ``platform_tools`` (built-in tools only)
    or ``all_tools`` (org custom code too). An org can override it with its own value.
    """

    __tablename__ = "platform_variables"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    value: Mapped[str | None] = mapped_column(Text)
    encrypted_value: Mapped[str | None] = mapped_column(Text)
    key_version: Mapped[str | None] = mapped_column(String(32))
    description: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    exposure: Mapped[str] = mapped_column(String(32), default="platform_tools", nullable=False)
    # Built-in tools it is limited to; empty means every built-in tool.
    tools: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # Whether an org's own value with this name replaces it for platform tools too. Off by
    # default: an org could otherwise point a platform tool (and the platform's other
    # secrets it sends) at a server of its choosing.
    org_override: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        CheckConstraint("kind IN ('secret', 'variable')", name="ck_platform_variables_kind"),
        CheckConstraint(
            "exposure IN ('platform_tools', 'all_tools')", name="ck_platform_variables_exposure"
        ),
        CheckConstraint(
            "(kind = 'secret' AND encrypted_value IS NOT NULL AND value IS NULL)"
            " OR (kind = 'variable' AND value IS NOT NULL AND encrypted_value IS NULL)",
            name="ck_platform_variables_value",
        ),
        UniqueConstraint("name", name="uq_platform_variables_name"),
    )


class OrgOidcSettings(Base, TenantScoped, TimestampMixin):
    """An organization's own OpenID Connect sign-in (one per organization)."""

    __tablename__ = "org_oidc_settings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    issuer: Mapped[str] = mapped_column(String(500), nullable=False)
    client_id: Mapped[str] = mapped_column(String(255), nullable=False)
    # Write-only. None means a public client (PKCE only).
    encrypted_client_secret: Mapped[str | None] = mapped_column(Text)
    key_version: Mapped[str | None] = mapped_column(String(32))
    scopes: Mapped[str] = mapped_column(String(500), default="openid email profile", nullable=False)
    # Optional overrides of what discovery says: authorization, token, jwks, userinfo, end_session.
    endpoints: Mapped[dict[str, str]] = mapped_column(JSON, default=dict, nullable=False)
    subject_claim: Mapped[str] = mapped_column(String(16), default="email", nullable=False)
    extra_params: Mapped[dict[str, str]] = mapped_column(JSON, default=dict, nullable=False)
    keep_tokens: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    email_claim: Mapped[str] = mapped_column(String(100), default="", nullable=False)
    first_name_claim: Mapped[str] = mapped_column(String(100), default="", nullable=False)
    last_name_claim: Mapped[str] = mapped_column(String(100), default="", nullable=False)
    allow_signup: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    signup_domains: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    signup_role: Mapped[Role] = mapped_column(Enum(Role), default=Role.end_user, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (UniqueConstraint("tenant_id", name="uq_org_oidc_settings_tenant"),)


class OrgSamlSettings(Base, TenantScoped, TimestampMixin):
    """An organization's SAML identity provider (one per organization)."""

    __tablename__ = "org_saml_settings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    enabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    idp_entity_id: Mapped[str] = mapped_column(String(500), nullable=False)
    idp_sso_url: Mapped[str] = mapped_column(String(1000), nullable=False)
    idp_slo_url: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    idp_cert_pem: Mapped[str] = mapped_column(Text, nullable=False)
    name_id_format: Mapped[str] = mapped_column(String(32), default="emailAddress", nullable=False)
    want_assertions_signed: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    want_response_signed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # Accept responses the IdP sends unasked (IdP-initiated). Off: they allow login CSRF.
    allow_idp_initiated: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    email_attribute: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    first_name_attribute: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    last_name_attribute: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    allow_signup: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    signup_domains: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    signup_role: Mapped[Role] = mapped_column(Enum(Role), default=Role.end_user, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (UniqueConstraint("tenant_id", name="uq_org_saml_settings_tenant"),)


class AgentMailInbox(Base, TenantScoped, TimestampMixin):
    """An AgentMail inbox an organization's agents send from and receive at.

    Set up by platform admins. The API key and webhook secret are encrypted and never
    returned. Incoming mail goes to ``target`` (a published team or flow) when one is set.
    """

    __tablename__ = "agentmail_inboxes"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    # AgentMail's inbox id: the address the inbox was created with. One org per inbox.
    inbox_id: Mapped[str] = mapped_column(String(320), nullable=False)
    encrypted_api_key: Mapped[str] = mapped_column(Text, nullable=False)
    api_key_version: Mapped[str] = mapped_column(String(32), nullable=False)
    encrypted_webhook_secret: Mapped[str | None] = mapped_column(Text)
    webhook_key_version: Mapped[str | None] = mapped_column(String(32))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    target_kind: Mapped[str | None] = mapped_column(String(16))
    target_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    last_event_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(String(300))
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        UniqueConstraint("inbox_id", name="uq_agentmail_inboxes_inbox_id"),
        CheckConstraint(
            "target_kind IS NULL OR target_kind IN ('team', 'workflow')",
            name="ck_agentmail_inboxes_target_kind",
        ),
    )


class AgentMailEvent(Base):
    """AgentMail webhook events already handled (retries reuse the event id)."""

    __tablename__ = "agentmail_events"
    event_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    tenant_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class SamlSeenAssertion(Base):
    """SAML assertions already used, kept until they expire, so none is accepted twice."""

    __tablename__ = "saml_seen_assertions"
    assertion_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    tenant_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class OrgEmbedSettings(Base, TenantScoped, TimestampMixin):
    """Embedding the workspace in another app: which pages may frame it, and sign-in."""

    __tablename__ = "org_embed_settings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    allowed_origins: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    token_signin: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    verify_url: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    verify_method: Mapped[str] = mapped_column(String(8), default="GET", nullable=False)
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=5, nullable=False)
    lowercase_user_id: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    user_id_field: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    user_id_template: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # Extra request headers for the verify call, as encrypted JSON (write-only).
    encrypted_headers: Mapped[str | None] = mapped_column(Text)
    key_version: Mapped[str | None] = mapped_column(String(32))
    id_token_signin: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (UniqueConstraint("tenant_id", name="uq_org_embed_settings_tenant"),)


class UserNotification(Base, TenantScoped, TimestampMixin):
    """In-app notification delivered to one org membership user."""

    __tablename__ = "user_notifications"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    batch_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    audience: Mapped[str] = mapped_column(String(16), nullable=False)
    # One of app.notifications.service.NOTIFICATION_TYPES.
    type: Mapped[str] = mapped_column(String(32), nullable=False, default="general")
    # "admin" (sent by a person) or "system" (sent by Atlas: schedules, tickets, approvals).
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="admin")
    # The recipient's own activity this is about; opening the notification opens it.
    activity_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    # An in-app path to open instead (always starts with "/").
    link: Mapped[str | None] = mapped_column(String(500))
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        CheckConstraint("audience IN ('user', 'all')", name="ck_user_notifications_audience"),
        UniqueConstraint("tenant_id", "id", name="uq_user_notifications_tenant_id"),
        Index("ix_user_notifications_user", "tenant_id", "user_id", "created_at"),
        Index("ix_user_notifications_batch", "tenant_id", "batch_id"),
    )


class PushSubscription(Base, TenantScoped, TimestampMixin):
    """A browser that asked for push notifications for one user (Web Push)."""

    __tablename__ = "push_subscriptions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    # The push service URL. Only known push services are accepted (no SSRF).
    endpoint: Mapped[str] = mapped_column(String(1000), nullable=False)
    p256dh: Mapped[str] = mapped_column(String(255), nullable=False)
    auth: Mapped[str] = mapped_column(String(255), nullable=False)
    label: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    last_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    __table_args__ = (
        UniqueConstraint("tenant_id", "endpoint", name="uq_push_subscription_endpoint"),
        Index("ix_push_subscriptions_user", "tenant_id", "user_id"),
    )


class WebPushKey(Base):
    """The VAPID key pair push services use to tell Atlas's pushes apart. Global."""

    __tablename__ = "web_push_keys"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    public_key: Mapped[str] = mapped_column(String(200), nullable=False)
    private_key_encrypted: Mapped[str] = mapped_column(Text, nullable=False)
    key_version: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class CreditAlertSettings(Base, TenantScoped, TimestampMixin):
    """A workspace's low-credit alerts: on/off and its thresholds (see app.alerts.service)."""

    __tablename__ = "credit_alert_settings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    # [{"id", "severity": low|warning|high, "threshold": credits, "label", "enabled"}]
    thresholds: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (UniqueConstraint("tenant_id", name="uq_credit_alert_settings_tenant"),)


class CreditAlertEvent(Base, TenantScoped):
    """One alert that fired. Each threshold fires at most once per top-up cycle."""

    __tablename__ = "credit_alert_events"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    threshold_id: Mapped[str] = mapped_column(String(36), nullable=False)
    severity: Mapped[str] = mapped_column(String(16), nullable=False)
    threshold: Mapped[int] = mapped_column(BigInteger, nullable=False)
    label: Mapped[str] = mapped_column(String(120), nullable=False)
    available: Mapped[int] = mapped_column(BigInteger, nullable=False)
    # "<wallet id>:<number of top-ups>" when it fired; every top-up starts a new cycle.
    cycle_key: Mapped[str] = mapped_column(String(64), nullable=False)
    recipients: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (
        UniqueConstraint(
            "tenant_id", "threshold_id", "cycle_key", name="uq_credit_alert_event_cycle"
        ),
        Index("ix_credit_alert_events_created", "tenant_id", "created_at"),
    )


class IntegrationSettings(Base, TenantScoped, TimestampMixin):
    """Which connected apps (app.integrations.catalog) a workspace offers its people."""

    __tablename__ = "integration_settings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    enabled_keys: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # Origins (scheme://host[:port]) a connect flow may return to besides the Atlas app.
    redirect_origins: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (UniqueConstraint("tenant_id", name="uq_integration_settings_tenant"),)


class IntegrationInstance(Base, TenantScoped, TimestampMixin):
    """A scoped connection: its own scopes and, optionally, the workspace's own OAuth app."""

    __tablename__ = "integration_instances"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    integration_key: Mapped[str] = mapped_column(String(32), nullable=False)
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    scopes: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # Empty means the platform's shared app.
    client_id: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    client_secret_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    key_version: Mapped[str] = mapped_column(String(32), default="local-v1", nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint(
            "tenant_id", "integration_key", "name", name="uq_integration_instance_name"
        ),
    )


class IntegrationConnection(Base, TenantScoped, TimestampMixin):
    """One person's linked account: encrypted tokens, never shown back to anyone."""

    __tablename__ = "integration_connections"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    integration_key: Mapped[str] = mapped_column(String(32), nullable=False)
    # IntegrationInstance id, or "" for the integration's default connection.
    instance_id: Mapped[str] = mapped_column(String(36), nullable=False, default="")
    account_id: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    account_label: Mapped[str] = mapped_column(String(320), nullable=False, default="")
    scopes: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    access_token_encrypted: Mapped[str] = mapped_column(Text, nullable=False)
    refresh_token_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    key_version: Mapped[str] = mapped_column(String(32), default="local-v1", nullable=False)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # active | needs_reconnect
    status: Mapped[str] = mapped_column(String(32), default="active", nullable=False)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(String(200))
    __table_args__ = (
        UniqueConstraint(
            "tenant_id",
            "user_id",
            "integration_key",
            "instance_id",
            name="uq_integration_connection_slot",
        ),
        Index("ix_integration_connections_key", "tenant_id", "integration_key"),
    )


class IntegrationOAuthFlow(Base):
    """A connect flow in progress: one use, ten minutes.

    Not row-level secured: the provider's callback arrives with no signed-in
    workspace, so it is found by the hash of its ``state``. It holds no token,
    only the PKCE verifier (encrypted), and is deleted when used.
    """

    __tablename__ = "integration_oauth_flows"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    integration_key: Mapped[str] = mapped_column(String(32), nullable=False)
    instance_id: Mapped[str] = mapped_column(String(36), nullable=False, default="")
    # Hash of the one-time link the browser opens to start (it sets the browser cookie).
    start_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    # Set when the browser starts: the provider's state and the browser cookie, hashed.
    state_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    browser_hash: Mapped[str | None] = mapped_column(String(64))
    verifier_encrypted: Mapped[str | None] = mapped_column(Text)
    key_version: Mapped[str] = mapped_column(String(32), default="local-v1", nullable=False)
    return_to: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    __table_args__ = (Index("ix_integration_oauth_flows_expires", "expires_at"),)


class TrainingSettings(Base, TenantScoped, TimestampMixin):
    """Whether approved training examples guide runs, and how many at a time."""

    __tablename__ = "training_settings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    use_in_runs: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    max_examples: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (UniqueConstraint("tenant_id", name="uq_training_settings_tenant"),)


class TrainingExample(Base, TenantScoped, TimestampMixin):
    """A question and the answer an agent or team should give, learned from real runs.

    Drafts come from analysing an activity (or are written by hand); only
    approved examples guide runs of their agent or team (see app.training).
    """

    __tablename__ = "training_examples"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    source_activity_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    question: Mapped[str] = mapped_column(Text, nullable=False)
    answer: Mapped[str] = mapped_column(Text, nullable=False)
    guidance: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # draft | approved
    status: Mapped[str] = mapped_column(String(16), default="draft", nullable=False)
    embedding: Mapped[list[float] | None] = mapped_column(Vector(1536))
    # Hash of the text the embedding was made from; a changed question needs a new one.
    embedded_hash: Mapped[str | None] = mapped_column(String(64))
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    approved_by: Mapped[str | None] = mapped_column(String(255))
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    use_count: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        CheckConstraint("target_type IN ('agent', 'team')", name="ck_training_example_target"),
        CheckConstraint("status IN ('draft', 'approved')", name="ck_training_example_status"),
        Index("ix_training_examples_target", "tenant_id", "target_type", "target_id", "status"),
        Index("ix_training_examples_activity", "tenant_id", "source_activity_id"),
    )


class TrainingAnalysis(Base, TenantScoped):
    """What an analysis of one activity found: a summary, strengths and gaps."""

    __tablename__ = "training_analyses"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    activity_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    went_well: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    to_improve: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    example_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    model_id: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (
        Index("ix_training_analyses_activity", "tenant_id", "activity_id", "created_at"),
        Index("ix_training_analyses_target", "tenant_id", "target_type", "target_id"),
    )


class Impression(Base, TenantScoped, TimestampMixin):
    """What one agent or team has learned about one person, and their feedback.

    One per (agent or team, person). Facts hang off it (ImpressionFact). Learned
    after that person's conversations when the agent's or team's Impressions
    switch is on, and added to the context of their later runs (app.impressions).
    """

    __tablename__ = "impressions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    impression: Mapped[str] = mapped_column(Text, nullable=False, default="")
    feedback: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # Where learning last got to: the conversation and how many runs it had then.
    learned_session_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    learned_run_count: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    learned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_impression_tenant_id"),
        UniqueConstraint(
            "tenant_id", "target_type", "target_id", "user_id", name="uq_impression_target_user"
        ),
        CheckConstraint("target_type IN ('agent', 'team')", name="ck_impression_target"),
        Index("ix_impressions_user", "tenant_id", "user_id"),
        Index("ix_impressions_updated", "tenant_id", "updated_at"),
    )


class ImpressionFact(Base, TenantScoped, TimestampMixin):
    """One thing an agent or team learned about a person (or an admin wrote down)."""

    __tablename__ = "impression_facts"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    impression_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    fact: Mapped[str] = mapped_column(Text, nullable=False)
    # learned (from a conversation) | manual (written by an admin)
    origin: Mapped[str] = mapped_column(String(16), nullable=False, default="learned")
    source_activity_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "impression_id"],
            ["impressions.tenant_id", "impressions.id"],
            ondelete="CASCADE",
            name="fk_impression_fact_impression",
        ),
        CheckConstraint("origin IN ('learned', 'manual')", name="ck_impression_fact_origin"),
        Index("ix_impression_facts_impression", "tenant_id", "impression_id"),
    )


# JSON documents: JSONB on Postgres (indexable, compared by value), plain JSON elsewhere.
StorageJSON = JSON().with_variant(JSONB(), "postgresql")


class Storage(Base, TenantScoped, TimestampMixin):
    """A workspace database that agents, teams and admins keep records in (app.storages).

    Tables and records live in storage_tables and storage_records. Agents name
    the storage (``name``) to use it; ``used_bytes`` is kept against the quota.
    """

    __tablename__ = "storages"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    display_name: Mapped[str] = mapped_column(String(120), nullable=False, default="")
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # How new tables start: schemaless (any record) or schemafull (defined fields only).
    schema_mode: Mapped[str] = mapped_column(String(16), nullable=False, default="schemaless")
    quota_mb: Mapped[int] = mapped_column(Integer, nullable=False, default=100)
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    used_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_storage_tenant_id"),
        UniqueConstraint("tenant_id", "name", name="uq_storage_name"),
        CheckConstraint("schema_mode IN ('schemaless', 'schemafull')", name="ck_storage_mode"),
        CheckConstraint("quota_mb BETWEEN 1 AND 10240", name="ck_storage_quota"),
    )


class StorageTable(Base, TenantScoped, TimestampMixin):
    """A table in a storage: its schema mode, defined fields and indexes."""

    __tablename__ = "storage_tables"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    storage_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    schema_mode: Mapped[str] = mapped_column(String(16), nullable=False, default="schemaless")
    # [{"name": "address.city", "type": "option<string>", "default": ...}]
    fields: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    # [{"name": "by_email", "fields": ["email"], "unique": true}]
    indexes: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    record_count: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    used_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_storage_table_tenant_id"),
        UniqueConstraint("tenant_id", "storage_id", "name", name="uq_storage_table_name"),
        ForeignKeyConstraint(
            ["tenant_id", "storage_id"],
            ["storages.tenant_id", "storages.id"],
            ondelete="CASCADE",
            name="fk_storage_table_storage",
        ),
        CheckConstraint(
            "schema_mode IN ('schemaless', 'schemafull')", name="ck_storage_table_mode"
        ),
    )


class StorageRecord(Base, TenantScoped, TimestampMixin):
    """One record (a JSON object) in a storage table, found by ``key`` (``table:key``)."""

    __tablename__ = "storage_records"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    storage_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    table_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    key: Mapped[str] = mapped_column(String(128), nullable=False)
    data: Mapped[dict[str, Any]] = mapped_column(StorageJSON, default=dict, nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint("tenant_id", "table_id", "key", name="uq_storage_record_key"),
        ForeignKeyConstraint(
            ["tenant_id", "table_id"],
            ["storage_tables.tenant_id", "storage_tables.id"],
            ondelete="CASCADE",
            name="fk_storage_record_table",
        ),
        Index("ix_storage_records_table", "tenant_id", "table_id", "created_at"),
    )


class MemoryGroup(Base, TenantScoped, TimestampMixin):
    """A shared memory: people, things and facts agents and teams learn and recall (app.memory).

    ``settings`` keeps only what an admin changed from the defaults (extraction
    prompt, evidence and retrieval limits), so new defaults reach every group.
    """

    __tablename__ = "memory_groups"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    settings: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_memory_group_tenant_id"),
        UniqueConstraint("tenant_id", "slug", name="uq_memory_group_slug"),
    )


class MemoryEntity(Base, TenantScoped, TimestampMixin):
    """A person, organisation, product, place or idea facts in a memory group are about."""

    __tablename__ = "memory_entities"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    group_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    # Lower-case, single-spaced name: one entity per name in a group.
    name_key: Mapped[str] = mapped_column(String(200), nullable=False)
    kind: Mapped[str] = mapped_column(String(32), nullable=False, default="other")
    summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_memory_entity_tenant_id"),
        UniqueConstraint("tenant_id", "group_id", "name_key", name="uq_memory_entity_name"),
        ForeignKeyConstraint(
            ["tenant_id", "group_id"],
            ["memory_groups.tenant_id", "memory_groups.id"],
            ondelete="CASCADE",
            name="fk_memory_entity_group",
        ),
    )


class MemoryFact(Base, TenantScoped, TimestampMixin):
    """One thing a memory group knows, as text and (optionally) subject -relation-> object.

    ``scope`` personal facts belong to ``owner_user_id`` and are only recalled in
    that person's runs. Learning never shares a fact by itself: a fact useful to
    everyone is kept personal with ``share_status`` requested until an admin
    approves it. ``invalid_at`` marks a fact that stopped being true (kept for history).
    """

    __tablename__ = "memory_facts"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    group_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    fact: Mapped[str] = mapped_column(Text, nullable=False)
    fact_key: Mapped[str] = mapped_column(String(64), nullable=False)
    # preference | correction | decision | procedure | outcome | other
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="other")
    subject_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    relation: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    object_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    scope: Mapped[str] = mapped_column(String(16), nullable=False, default="shared")
    owner_user_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # learned | admin
    origin: Mapped[str] = mapped_column(String(16), nullable=False, default="admin")
    source_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    source_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    source_activity_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    # none | requested | approved | rejected
    share_status: Mapped[str] = mapped_column(String(16), nullable=False, default="none")
    share_note: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # A shared fact this one would replace once approved.
    replaces_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    share_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    share_decided_by: Mapped[str | None] = mapped_column(String(255))
    share_decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    valid_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    invalid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    invalidated_by: Mapped[str | None] = mapped_column(String(255))
    embedding: Mapped[list[float] | None] = mapped_column(Vector(1536))
    embedded_hash: Mapped[str | None] = mapped_column(String(64))
    use_count: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    updated_by: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_memory_fact_tenant_id"),
        ForeignKeyConstraint(
            ["tenant_id", "group_id"],
            ["memory_groups.tenant_id", "memory_groups.id"],
            ondelete="CASCADE",
            name="fk_memory_fact_group",
        ),
        CheckConstraint("scope IN ('shared', 'personal')", name="ck_memory_fact_scope"),
        CheckConstraint(
            "scope = 'shared' OR owner_user_id IS NOT NULL", name="ck_memory_fact_owner"
        ),
        CheckConstraint("origin IN ('learned', 'admin')", name="ck_memory_fact_origin"),
        CheckConstraint(
            "share_status IN ('none', 'requested', 'approved', 'rejected')",
            name="ck_memory_fact_share",
        ),
        Index("ix_memory_facts_group", "tenant_id", "group_id", "invalid_at"),
        Index("ix_memory_facts_owner", "tenant_id", "owner_user_id"),
        Index("ix_memory_facts_share", "tenant_id", "share_status"),
        Index("ix_memory_facts_key", "tenant_id", "group_id", "fact_key"),
    )


class MemoryIngest(Base, TenantScoped, TimestampMixin):
    """How far learning got in one conversation for one memory group."""

    __tablename__ = "memory_ingests"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    group_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    activity_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    learned_run_count: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    learned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    facts_added: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    __table_args__ = (
        UniqueConstraint("tenant_id", "group_id", "activity_id", name="uq_memory_ingest"),
        ForeignKeyConstraint(
            ["tenant_id", "group_id"],
            ["memory_groups.tenant_id", "memory_groups.id"],
            ondelete="CASCADE",
            name="fk_memory_ingest_group",
        ),
    )


class ChannelBinding(Base, TenantScoped, TimestampMixin):
    """Maps an external messaging channel to a published team or workflow."""

    __tablename__ = "channel_bindings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    provider: Mapped[str] = mapped_column(String(32), nullable=False)
    credential_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    target_type: Mapped[str] = mapped_column(String(32), nullable=False)
    target_config_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    external_config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    __table_args__ = (
        CheckConstraint(
            "provider IN ('slack', 'telegram', 'whatsapp')",
            name="ck_channel_bindings_provider",
        ),
        CheckConstraint(
            "target_type IN ('team', 'workflow')",
            name="ck_channel_bindings_target_type",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "credential_id"],
            ["tenant_credentials.tenant_id", "tenant_credentials.id"],
            ondelete="RESTRICT",
            name="fk_channel_binding_tenant_credential",
        ),
        Index("ix_channel_bindings_provider", "tenant_id", "provider"),
        UniqueConstraint("tenant_id", "id", name="uq_channel_binding_tenant_id"),
    )


class ChannelIdentity(Base, TenantScoped):
    """What Slack said about one of its users, for matching them to a member.

    Only Slack's answer is kept (the email, or why there is none), for a day. Whether
    that email belongs to an active member is checked again on every message.
    """

    __tablename__ = "channel_identities"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    binding_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("channel_bindings.id", ondelete="CASCADE"), nullable=False
    )
    # Slack's user id (U…) and the workspace (T…) the message came from.
    external_user: Mapped[str] = mapped_column(String(64), nullable=False)
    workspace: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    display_name: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    email: Mapped[str | None] = mapped_column(String(320))
    # Why there is no email: missing_scope, other_workspace, unconfirmed_email, bot, …
    problem: Mapped[str | None] = mapped_column(String(64))
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    __table_args__ = (
        UniqueConstraint("binding_id", "external_user", name="uq_channel_identity_user"),
    )


class ChannelEvent(Base):
    """Slack events already taken (Slack sends one again when the answer is slow)."""

    __tablename__ = "channel_events"
    event_key: Mapped[str] = mapped_column(String(255), primary_key=True)
    tenant_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class ServiceAccount(Base, TenantScoped, TimestampMixin):
    """A non-person account (an integration, a job). It has no sign-in and acts only
    through its API keys, which keep working when people leave. Turning it off stops
    every one of its keys."""

    __tablename__ = "service_accounts"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[Role] = mapped_column(
        Enum(Role), nullable=False, default=Role.end_user, server_default="end_user"
    )
    department_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("departments.id", ondelete="SET NULL"), nullable=True
    )
    purpose: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    # Before API keys, an account was one token. Those tokens moved to api_keys
    # (migration 0023); the columns stay only so old rows keep loading.
    token_prefix: Mapped[str | None] = mapped_column(String(24), nullable=True)
    token_hash: Mapped[str | None] = mapped_column(String(64), unique=True, nullable=True)
    scopes: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        Index("ix_service_accounts_tenant_active", "tenant_id", "revoked_at"),
        UniqueConstraint("tenant_id", "id", name="uq_service_account_tenant_id"),
    )


class ApiKey(Base, TenantScoped, TimestampMixin):
    """A key for the API. It acts as one person (personal) or one service account, with
    a role no higher than what that subject holds right now. Only its hash is kept."""

    __tablename__ = "api_keys"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    description: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    key_prefix: Mapped[str] = mapped_column(String(32), nullable=False)
    key_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    # "user" (personal: subject_id is the person's user id) or "service_account".
    subject_type: Mapped[str] = mapped_column(String(16), nullable=False)
    subject_id: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[Role] = mapped_column(
        Enum(Role), nullable=False, default=Role.end_user, server_default="end_user"
    )
    read_only: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # Only MCP scopes: MCP is reached by scope, not by role.
    scopes: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        Index("ix_api_keys_tenant_subject", "tenant_id", "subject_type", "subject_id"),
        CheckConstraint(
            "subject_type IN ('user', 'service_account')", name="ck_api_keys_subject_type"
        ),
    )


class ConversationSession(Base, TenantScoped, TimestampMixin):
    __tablename__ = "conversation_sessions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    external_session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    target_type: Mapped[str] = mapped_column(String(16), default="agent", nullable=False)
    agent_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    agent_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    team_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    team_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    workflow_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    workflow_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    verified_end_user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, nullable=True, index=True)
    title: Mapped[str | None] = mapped_column(String(255))
    runtime_session_id: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    runtime_user_id: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    last_run_id: Mapped[str | None] = mapped_column(String(255))
    status: Mapped[str] = mapped_column(String(32), default="active", nullable=False)
    # Activities: where the conversation came from and a running summary of its runs.
    channel: Mapped[str] = mapped_column(
        String(24), default="chat", server_default="chat", nullable=False
    )
    activity_status: Mapped[str | None] = mapped_column(String(16))
    last_activity_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    first_message: Mapped[str | None] = mapped_column(String(500))
    run_count: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    input_tokens: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    output_tokens: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    total_tokens: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    cache_read_tokens: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    cache_write_tokens: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    reasoning_tokens: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    duration_ms: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_conversation_session_tenant_id"),
        Index("ix_conversation_sessions_tenant_activity", "tenant_id", "last_activity_at"),
        Index("ix_conversation_sessions_tenant_channel", "tenant_id", "channel"),
        Index(
            "ix_conversation_sessions_tenant_activity_status", "tenant_id", "activity_status"
        ),
        ForeignKeyConstraint(
            ["tenant_id", "agent_config_id", "agent_version_id"],
            ["agent_versions.tenant_id", "agent_versions.agent_config_id", "agent_versions.id"],
            ondelete="RESTRICT",
            name="fk_conversation_agent_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id", "team_version_id"],
            ["team_versions.tenant_id", "team_versions.team_config_id", "team_versions.id"],
            ondelete="RESTRICT",
            name="fk_conversation_team_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id", "workflow_version_id"],
            [
                "workflow_versions.tenant_id",
                "workflow_versions.workflow_config_id",
                "workflow_versions.id",
            ],
            ondelete="RESTRICT",
            name="fk_conversation_workflow_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "verified_end_user_id"],
            ["end_users.tenant_id", "end_users.id"],
            ondelete="SET NULL",
            name="fk_conversation_verified_end_user",
        ),
        Index(
            "uq_conversation_session_tenant_external",
            "tenant_id",
            "external_session_id",
            unique=True,
        ),
        CheckConstraint(
            "(target_type = 'agent' AND agent_config_id IS NOT NULL AND "
            "agent_version_id IS NOT NULL AND team_config_id IS NULL AND team_version_id IS NULL "
            "AND workflow_config_id IS NULL AND workflow_version_id IS NULL) "
            "OR (target_type = 'team' AND team_config_id IS NOT NULL AND "
            "team_version_id IS NOT NULL AND agent_config_id IS NULL AND agent_version_id IS NULL "
            "AND workflow_config_id IS NULL AND workflow_version_id IS NULL) "
            "OR (target_type = 'workflow' AND workflow_config_id IS NOT NULL AND "
            "workflow_version_id IS NOT NULL AND agent_config_id IS NULL "
            "AND agent_version_id IS NULL "
            "AND team_config_id IS NULL AND team_version_id IS NULL)",
            name="ck_conversation_session_target",
        ),
    )


class EndUser(Base, TenantScoped, TimestampMixin):
    """Verified customer / portal user for a tenant (not Clerk staff)."""

    __tablename__ = "end_users"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(320), nullable=False)
    display_name: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    email_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    user_metadata: Mapped[dict[str, Any]] = mapped_column(
        "metadata", JSON, default=dict, nullable=False
    )
    __table_args__ = (
        UniqueConstraint("tenant_id", "email", name="uq_end_user_tenant_email"),
        UniqueConstraint("tenant_id", "id", name="uq_end_user_tenant_id"),
        Index("ix_end_users_tenant_email", "tenant_id", "email"),
    )


class VerificationChallenge(Base, TenantScoped, TimestampMixin):
    __tablename__ = "verification_challenges"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(320), nullable=False)
    code_hash: Mapped[str] = mapped_column(String(128), nullable=False)
    purpose: Mapped[str] = mapped_column(String(32), default="bind_session", nullable=False)
    external_session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    guest_user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    attempt_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_verification_challenge_tenant_id"),
        Index(
            "ix_verification_challenges_lookup",
            "tenant_id",
            "external_session_id",
            "email",
        ),
    )


class EndUserSessionBind(Base, TenantScoped, TimestampMixin):
    """Binds a public chat session to a verified end user (before or after pin)."""

    __tablename__ = "end_user_session_binds"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    external_session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    guest_user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    end_user_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    __table_args__ = (
        UniqueConstraint(
            "tenant_id", "external_session_id", name="uq_end_user_session_bind_session"
        ),
        UniqueConstraint("tenant_id", "id", name="uq_end_user_session_bind_tenant_id"),
        ForeignKeyConstraint(
            ["tenant_id", "end_user_id"],
            ["end_users.tenant_id", "end_users.id"],
            ondelete="CASCADE",
            name="fk_end_user_session_bind_user",
        ),
    )


class ApprovalBinding(Base, TenantScoped, TimestampMixin):
    __tablename__ = "approval_bindings"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    tool_name: Mapped[str] = mapped_column(String(100), nullable=False)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    redacted_arguments: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    status: Mapped[ApprovalStatus] = mapped_column(
        Enum(ApprovalStatus), default=ApprovalStatus.pending, nullable=False
    )
    resolved_by: Mapped[str | None] = mapped_column(String(255))
    run_id: Mapped[str] = mapped_column(
        String(255), default=lambda: f"legacy:{uuid.uuid4()}", nullable=False, index=True
    )
    requirement_id: Mapped[str] = mapped_column(
        String(255), default=lambda: f"legacy:{uuid.uuid4()}", nullable=False
    )
    requirement: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    decision_reason: Mapped[str | None] = mapped_column(String(1000))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    continued_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    continuation_error: Mapped[str | None] = mapped_column(String(1000))
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "session_id"],
            ["conversation_sessions.tenant_id", "conversation_sessions.id"],
            ondelete="CASCADE",
            name="fk_approval_tenant_session",
        ),
        Index("uq_approval_requirement", "tenant_id", "run_id", "requirement_id", unique=True),
    )


class TraceRecord(Base, TenantScoped):
    __tablename__ = "trace_records"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    run_id: Mapped[str | None] = mapped_column(String(255), index=True)
    session_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    external_session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    version_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="running", nullable=False)
    input: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    output: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    metadata_: Mapped[dict[str, Any]] = mapped_column(
        "metadata", JSON, default=dict, nullable=False
    )
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    duration_ms: Mapped[int | None] = mapped_column(Integer)
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_trace_record_tenant_id"),
        ForeignKeyConstraint(
            ["tenant_id", "session_id"],
            ["conversation_sessions.tenant_id", "conversation_sessions.id"],
            ondelete="CASCADE",
            name="fk_trace_record_tenant_session",
        ),
        Index("ix_trace_records_tenant_started", "tenant_id", "started_at"),
        Index("ix_trace_records_tenant_status", "tenant_id", "status"),
    )


class ActivityFeedback(Base, TenantScoped):
    """A thumbs up or down (and optional comment) on one run of a conversation."""

    __tablename__ = "activity_feedback"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    trace_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    user_id: Mapped[str] = mapped_column(String(255), nullable=False)
    rating: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    comment: Mapped[str | None] = mapped_column(String(2000))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "session_id"],
            ["conversation_sessions.tenant_id", "conversation_sessions.id"],
            ondelete="CASCADE",
            name="fk_activity_feedback_session",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "trace_id"],
            ["trace_records.tenant_id", "trace_records.id"],
            ondelete="CASCADE",
            name="fk_activity_feedback_trace",
        ),
        CheckConstraint("rating IN (-1, 1)", name="ck_activity_feedback_rating"),
        Index("ix_activity_feedback_tenant_session", "tenant_id", "session_id"),
        Index(
            "uq_activity_feedback_user_trace", "tenant_id", "trace_id", "user_id", unique=True
        ),
    )


class SupportTicket(Base, TenantScoped, TimestampMixin):
    """A support request raised against one activity (conversation).

    ``status`` is open (unclaimed), in_progress, escalated (waiting for L2) or
    resolved. ``level`` is 1 until the ticket is escalated, then 2.
    """

    __tablename__ = "support_tickets"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    session_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    requester_id: Mapped[str] = mapped_column(String(255), nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    message: Mapped[str | None] = mapped_column(String(2000))
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="open")
    level: Mapped[int] = mapped_column(SmallInteger, nullable=False, default=1)
    assignee_id: Mapped[str | None] = mapped_column(String(255))
    escalated_by: Mapped[str | None] = mapped_column(String(255))
    resolution: Mapped[str | None] = mapped_column(String(2000))
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "session_id"],
            ["conversation_sessions.tenant_id", "conversation_sessions.id"],
            ondelete="CASCADE",
            name="fk_support_tickets_session",
        ),
        CheckConstraint(
            "status IN ('open', 'in_progress', 'escalated', 'resolved')",
            name="ck_support_tickets_status",
        ),
        CheckConstraint("level IN (1, 2)", name="ck_support_tickets_level"),
        UniqueConstraint("tenant_id", "id", name="uq_support_tickets_tenant_id"),
        Index("uq_support_tickets_number", "tenant_id", "number", unique=True),
        Index("ix_support_tickets_tenant_status", "tenant_id", "status", "level"),
        Index("ix_support_tickets_tenant_session", "tenant_id", "session_id"),
    )


class SupportTicketEvent(Base, TenantScoped):
    """One step in a ticket's history: created, work_started, escalated, resolved."""

    __tablename__ = "support_ticket_events"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    ticket_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    kind: Mapped[str] = mapped_column(String(24), nullable=False)
    actor_id: Mapped[str] = mapped_column(String(255), nullable=False)
    note: Mapped[str | None] = mapped_column(String(2000))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "ticket_id"],
            ["support_tickets.tenant_id", "support_tickets.id"],
            ondelete="CASCADE",
            name="fk_support_ticket_events_ticket",
        ),
        Index("ix_support_ticket_events_ticket", "tenant_id", "ticket_id", "created_at"),
    )


class TraceSpan(Base, TenantScoped):
    __tablename__ = "trace_spans"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    trace_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    parent_span_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    kind: Mapped[str] = mapped_column(String(32), nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="running", nullable=False)
    sequence: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    attributes: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    input: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    output: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    error: Mapped[str | None] = mapped_column(String(2000))
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    duration_ms: Mapped[int | None] = mapped_column(Integer)
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "trace_id"],
            ["trace_records.tenant_id", "trace_records.id"],
            ondelete="CASCADE",
            name="fk_trace_span_tenant_trace",
        ),
        Index("ix_trace_spans_trace_sequence", "tenant_id", "trace_id", "sequence"),
    )


class EvalDefinition(Base, TenantScoped, TimestampMixin):
    __tablename__ = "eval_definitions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    slug: Mapped[str] = mapped_column(String(100), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    suite: Mapped[str] = mapped_column(String(32), default="smoke", nullable=False)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    agent_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    agent_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    team_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    team_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    workflow_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    workflow_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    cases: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    pass_threshold: Mapped[float] = mapped_column(Float, default=1.0, nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    run_on_publish: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_eval_definition_tenant_id"),
        UniqueConstraint("tenant_id", "slug", name="uq_eval_definition_tenant_slug"),
        ForeignKeyConstraint(
            ["tenant_id", "agent_config_id", "agent_version_id"],
            ["agent_versions.tenant_id", "agent_versions.agent_config_id", "agent_versions.id"],
            ondelete="CASCADE",
            name="fk_eval_definition_agent_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id", "team_version_id"],
            ["team_versions.tenant_id", "team_versions.team_config_id", "team_versions.id"],
            ondelete="CASCADE",
            name="fk_eval_definition_team_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id", "workflow_version_id"],
            [
                "workflow_versions.tenant_id",
                "workflow_versions.workflow_config_id",
                "workflow_versions.id",
            ],
            ondelete="CASCADE",
            name="fk_eval_definition_workflow_version",
        ),
        CheckConstraint(
            "(target_type = 'agent' AND agent_config_id IS NOT NULL AND "
            "agent_version_id IS NOT NULL AND team_config_id IS NULL AND "
            "team_version_id IS NULL AND workflow_config_id IS NULL AND "
            "workflow_version_id IS NULL) OR "
            "(target_type = 'team' AND team_config_id IS NOT NULL AND "
            "team_version_id IS NOT NULL AND agent_config_id IS NULL AND "
            "agent_version_id IS NULL AND workflow_config_id IS NULL AND "
            "workflow_version_id IS NULL) OR "
            "(target_type = 'workflow' AND workflow_config_id IS NOT NULL AND "
            "workflow_version_id IS NOT NULL AND agent_config_id IS NULL AND "
            "agent_version_id IS NULL AND team_config_id IS NULL AND team_version_id IS NULL)",
            name="ck_eval_definition_target",
        ),
        CheckConstraint(
            "pass_threshold >= 0 AND pass_threshold <= 1",
            name="ck_eval_definition_threshold",
        ),
        Index("ix_eval_definitions_tenant_suite", "tenant_id", "suite"),
    )

    @property
    def target_id(self) -> uuid.UUID:
        value = self.agent_config_id or self.team_config_id or self.workflow_config_id
        assert value is not None
        return value

    @property
    def version_id(self) -> uuid.UUID:
        value = self.agent_version_id or self.team_version_id or self.workflow_version_id
        assert value is not None
        return value


class EvalRun(Base, TenantScoped):
    __tablename__ = "eval_runs"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    eval_definition_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    version_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    trigger: Mapped[str] = mapped_column(String(32), default="manual", nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="running", nullable=False)
    score: Mapped[float | None] = mapped_column(Float)
    passed: Mapped[bool | None] = mapped_column(Boolean)
    total_cases: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    passed_cases: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    input_tokens: Mapped[int | None] = mapped_column(Integer)
    output_tokens: Mapped[int | None] = mapped_column(Integer)
    estimated_cost_usd: Mapped[float | None] = mapped_column(Float)
    error: Mapped[str | None] = mapped_column(String(2000))
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_eval_run_tenant_id"),
        ForeignKeyConstraint(
            ["tenant_id", "eval_definition_id"],
            ["eval_definitions.tenant_id", "eval_definitions.id"],
            ondelete="CASCADE",
            name="fk_eval_run_tenant_definition",
        ),
        Index("ix_eval_runs_tenant_started", "tenant_id", "started_at"),
    )


class EvalCaseResult(Base, TenantScoped):
    __tablename__ = "eval_case_results"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    eval_run_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    case_key: Mapped[str] = mapped_column(String(100), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    input: Mapped[str] = mapped_column(Text, nullable=False)
    expected_output: Mapped[str] = mapped_column(Text, nullable=False)
    actual_output: Mapped[str | None] = mapped_column(Text)
    evaluator: Mapped[str] = mapped_column(String(32), default="contains", nullable=False)
    score: Mapped[float] = mapped_column(Float, default=0, nullable=False)
    passed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    input_tokens: Mapped[int | None] = mapped_column(Integer)
    output_tokens: Mapped[int | None] = mapped_column(Integer)
    estimated_cost_usd: Mapped[float | None] = mapped_column(Float)
    error: Mapped[str | None] = mapped_column(String(2000))
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (
        ForeignKeyConstraint(
            ["tenant_id", "eval_run_id"],
            ["eval_runs.tenant_id", "eval_runs.id"],
            ondelete="CASCADE",
            name="fk_eval_case_result_tenant_run",
        ),
        UniqueConstraint(
            "tenant_id", "eval_run_id", "case_key", name="uq_eval_case_result_run_key"
        ),
    )


class MetricDailyAggregate(Base, TenantScoped, TimestampMixin):
    __tablename__ = "metric_daily_aggregates"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    metric_date: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    run_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    success_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    error_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    paused_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    latency_p50_ms: Mapped[int | None] = mapped_column(Integer)
    latency_p95_ms: Mapped[int | None] = mapped_column(Integer)
    input_tokens: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    output_tokens: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    estimated_cost_usd: Mapped[float] = mapped_column(Float, default=0, nullable=False)
    tool_calls: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    approval_waits: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    unique_sessions: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    top_tools: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    __table_args__ = (
        # NULLS NOT DISTINCT so Postgres treats NULL target_id (tenant-wide
        # "all" rows) as unique; SQLite ignores the dialect flag and still
        # create_all's cleanly for the test harness.
        UniqueConstraint(
            "tenant_id",
            "metric_date",
            "target_type",
            "target_id",
            name="uq_metric_daily_dimension",
            postgresql_nulls_not_distinct=True,
        ),
        Index("ix_metric_daily_tenant_date", "tenant_id", "metric_date"),
    )


class Schedule(Base, TenantScoped, TimestampMixin):
    __tablename__ = "schedules"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    # "org": made by an admin. "user": a member's own schedule, run as them.
    scope: Mapped[str] = mapped_column(String(8), default="org", nullable=False)
    # The member a personal schedule belongs to; "" for org schedules.
    owner_user_id: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    wing_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    # "self", "users" or "org" (see app.scheduler.audience).
    audience: Mapped[str] = mapped_column(String(8), default="self", nullable=False)
    audience_user_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # See app.scheduler.timing. Empty on rows from before timing: those use cron_expression.
    timing: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    cron_expression: Mapped[str | None] = mapped_column(String(255))
    timezone: Mapped[str] = mapped_column(String(100), default="UTC", nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    agent_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    agent_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    team_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    team_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    workflow_config_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    workflow_version_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    input_payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), nullable=False)
    last_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    last_status: Mapped[str | None] = mapped_column(String(32))
    last_error: Mapped[str | None] = mapped_column(String(2000))
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_schedule_tenant_id"),
        UniqueConstraint("tenant_id", "owner_user_id", "name", name="uq_schedule_owner_name"),
        ForeignKeyConstraint(
            ["tenant_id", "wing_id"],
            ["wings.tenant_id", "wings.id"],
            ondelete="CASCADE",
            name="fk_schedule_tenant_wing",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "agent_config_id", "agent_version_id"],
            ["agent_versions.tenant_id", "agent_versions.agent_config_id", "agent_versions.id"],
            ondelete="RESTRICT",
            name="fk_schedule_agent_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "team_config_id", "team_version_id"],
            ["team_versions.tenant_id", "team_versions.team_config_id", "team_versions.id"],
            ondelete="RESTRICT",
            name="fk_schedule_team_version",
        ),
        ForeignKeyConstraint(
            ["tenant_id", "workflow_config_id", "workflow_version_id"],
            [
                "workflow_versions.tenant_id",
                "workflow_versions.workflow_config_id",
                "workflow_versions.id",
            ],
            ondelete="RESTRICT",
            name="fk_schedule_workflow_version",
        ),
        CheckConstraint(
            "(target_type = 'agent' AND agent_config_id IS NOT NULL AND "
            "agent_version_id IS NOT NULL AND team_config_id IS NULL AND "
            "team_version_id IS NULL AND workflow_config_id IS NULL AND "
            "workflow_version_id IS NULL) OR "
            "(target_type = 'team' AND team_config_id IS NOT NULL AND "
            "team_version_id IS NOT NULL AND agent_config_id IS NULL AND "
            "agent_version_id IS NULL AND workflow_config_id IS NULL AND "
            "workflow_version_id IS NULL) OR "
            "(target_type = 'workflow' AND workflow_config_id IS NOT NULL AND "
            "workflow_version_id IS NOT NULL AND agent_config_id IS NULL AND "
            "agent_version_id IS NULL AND team_config_id IS NULL AND team_version_id IS NULL)",
            name="ck_schedule_target",
        ),
        Index("ix_schedules_tenant_due", "tenant_id", "enabled", "next_run_at"),
        Index("ix_schedules_tenant_wing", "tenant_id", "wing_id"),
    )

    @property
    def target_id(self) -> uuid.UUID:
        value = self.agent_config_id or self.team_config_id or self.workflow_config_id
        assert value is not None
        return value

    @property
    def version_id(self) -> uuid.UUID:
        value = self.agent_version_id or self.team_version_id or self.workflow_version_id
        assert value is not None
        return value


class ScheduleRun(Base, TenantScoped):
    __tablename__ = "schedule_runs"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    schedule_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False, index=True)
    trigger: Mapped[str] = mapped_column(String(16), nullable=False)
    # queued -> running -> completed | error; or skipped (the run was not allowed to start).
    status: Mapped[str] = mapped_column(String(32), default="queued", nullable=False)
    # Who the run is for: None for an org schedule's own run.
    user_id: Mapped[str | None] = mapped_column(String(255))
    session_id: Mapped[str] = mapped_column(String(255), nullable=False)
    # The activity (conversation session) the run produced.
    activity_id: Mapped[uuid.UUID | None] = mapped_column(Uuid)
    run_id: Mapped[str | None] = mapped_column(String(255))
    output: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    error: Mapped[str | None] = mapped_column(String(2000))
    scheduled_for: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    queued_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_schedule_run_tenant_id"),
        Index("ix_schedule_runs_tenant_status", "tenant_id", "status"),
        ForeignKeyConstraint(
            ["tenant_id", "schedule_id"],
            ["schedules.tenant_id", "schedules.id"],
            ondelete="CASCADE",
            name="fk_schedule_run_tenant_schedule",
        ),
        Index("ix_schedule_runs_tenant_started", "tenant_id", "started_at"),
    )


class AuditEvent(Base, TenantScoped):
    __tablename__ = "audit_events"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    actor_id: Mapped[str] = mapped_column(String(255), nullable=False)
    action: Mapped[str] = mapped_column(String(100), nullable=False)
    resource_type: Mapped[str] = mapped_column(String(100), nullable=False)
    resource_id: Mapped[str | None] = mapped_column(String(255))
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class AuthUser(Base, TimestampMixin):
    """A person who can sign in to Atlas. Global: one account, one home organization.

    ``id`` is the ``user_id`` memberships and every other table refer to.
    The password is stored only as an Argon2id hash.
    """

    __tablename__ = "auth_users"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(320), nullable=False, unique=True)
    display_name: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    password_hash: Mapped[str | None] = mapped_column(String(512))
    # tenants.auth_org_id of the user's home workspace (None for platform-only admins).
    org_id: Mapped[str | None] = mapped_column(String(255), index=True)
    platform_admin: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    email_verified: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    failed_logins: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    password_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AuthExternalIdentity(Base):
    """A Google, Microsoft or organization SSO (OIDC, SAML) account linked to an Atlas user."""

    __tablename__ = "auth_external_identities"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    provider: Mapped[str] = mapped_column(String(64), nullable=False)
    subject: Mapped[str] = mapped_column(String(255), nullable=False)
    email: Mapped[str | None] = mapped_column(String(320))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        UniqueConstraint("provider", "subject", name="uq_auth_external_identity_subject"),
    )


class AuthSession(Base):
    """One signed-in device. Access tokens carry its id (``sid``) and are refused
    as soon as it is revoked, so sign-out and disabling a user take effect at once."""

    __tablename__ = "auth_sessions"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    method: Mapped[str] = mapped_column(String(16), nullable=False)
    user_agent: Mapped[str | None] = mapped_column(String(255))
    ip: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    idle_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoke_reason: Mapped[str | None] = mapped_column(String(64))
    # A support session (method "support"): the link a platform admin used to sign in as
    # this person. Lets the person, the org and the platform see who it really was.
    support_grant_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("auth_support_grants.id", ondelete="SET NULL"), index=True
    )


class AuthRefreshToken(Base):
    """Refresh tokens, stored as SHA-256 hashes. Each is used once and replaced;
    presenting a used one again ends the session (it was probably stolen)."""

    __tablename__ = "auth_refresh_tokens"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("auth_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AuthSigningKey(Base):
    """RS256 keys that sign access tokens. The private key is stored encrypted."""

    __tablename__ = "auth_signing_keys"
    kid: Mapped[str] = mapped_column(String(64), primary_key=True)
    private_key_encrypted: Mapped[str] = mapped_column(Text, nullable=False)
    key_version: Mapped[str] = mapped_column(String(64), nullable=False)
    public_jwk: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    retired_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AuthActionToken(Base):
    """One-time links: password reset and invitations. Stored as SHA-256 hashes."""

    __tablename__ = "auth_action_tokens"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    purpose: Mapped[str] = mapped_column(String(24), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    created_by: Mapped[str | None] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        CheckConstraint(
            "purpose IN ('reset_password', 'invite')", name="ck_auth_action_tokens_purpose"
        ),
    )


class AuthSupportGrant(Base):
    """Support Mode: a one-time link a platform admin made to sign in as someone.

    Only the SHA-256 hash of the link's token is kept. The link works once, for a few
    minutes; the session it starts is short and can be ended from either side.
    """

    __tablename__ = "auth_support_grants"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    admin_user_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    admin_email: Mapped[str] = mapped_column(String(320), nullable=False, default="")
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("auth_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    target: Mapped[str] = mapped_column(String(8), nullable=False)
    reason: Mapped[str] = mapped_column(String(500), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (
        CheckConstraint("target IN ('user', 'admin')", name="ck_auth_support_grants_target"),
    )


class PlatformAuditEvent(Base):
    """Audit trail for platform-wide actions that cannot belong to one RLS scope."""

    __tablename__ = "platform_audit_events"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    actor_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    action: Mapped[str] = mapped_column(String(100), nullable=False)
    tenant_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("tenants.id", ondelete="SET NULL"), index=True
    )
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False, index=True
    )


class BillingPlan(Base, TimestampMixin):
    """Configurable subscription + usage rates (platform → tenant or tenant → user)."""

    __tablename__ = "billing_plans"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    scope: Mapped[str] = mapped_column(String(16), nullable=False)
    tenant_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("tenants.id", ondelete="CASCADE"), nullable=True, index=True
    )
    slug: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    monthly_price_cents: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    included_credits_monthly: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    credits_per_1k_input_tokens: Mapped[int] = mapped_column(Integer, default=10, nullable=False)
    credits_per_1k_output_tokens: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    credit_pack_credits: Mapped[int] = mapped_column(Integer, default=1000, nullable=False)
    credit_pack_price_cents: Mapped[int] = mapped_column(Integer, default=1000, nullable=False)
    stripe_monthly_price_id: Mapped[str | None] = mapped_column(String(255))
    stripe_credit_pack_price_id: Mapped[str | None] = mapped_column(String(255))
    razorpay_monthly_plan_id: Mapped[str | None] = mapped_column(String(255))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    __table_args__ = (
        CheckConstraint("scope IN ('platform', 'tenant')", name="ck_billing_plans_scope"),
        UniqueConstraint("scope", "tenant_id", "slug", name="uq_billing_plan_scope_slug"),
    )


class BillingWallet(Base, TenantScoped, TimestampMixin):
    __tablename__ = "billing_wallets"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    owner_type: Mapped[str] = mapped_column(String(16), nullable=False)
    owner_id: Mapped[str] = mapped_column(String(255), nullable=False)
    balance_credits: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    allowance_remaining: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    plan_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid, ForeignKey("billing_plans.id", ondelete="SET NULL"), nullable=True
    )
    subscription_status: Mapped[str] = mapped_column(String(32), default="none", nullable=False)
    period_start: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    period_end: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    stripe_customer_id: Mapped[str | None] = mapped_column(String(255))
    stripe_subscription_id: Mapped[str | None] = mapped_column(String(255))
    razorpay_customer_id: Mapped[str | None] = mapped_column(String(255))
    __table_args__ = (
        CheckConstraint(
            "owner_type IN ('tenant', 'user')", name="ck_billing_wallets_owner_type"
        ),
        UniqueConstraint(
            "tenant_id", "owner_type", "owner_id", name="uq_billing_wallet_owner"
        ),
        UniqueConstraint("tenant_id", "id", name="uq_billing_wallet_tenant_id"),
    )


class BillingLedgerEntry(Base, TenantScoped):
    __tablename__ = "billing_ledger"
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    wallet_id: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
    entry_type: Mapped[str] = mapped_column(String(32), nullable=False)
    amount_credits: Mapped[int] = mapped_column(Integer, nullable=False)
    balance_after: Mapped[int] = mapped_column(Integer, nullable=False)
    reference_type: Mapped[str | None] = mapped_column(String(32))
    reference_id: Mapped[str | None] = mapped_column(String(255))
    description: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    details: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    created_by: Mapped[str] = mapped_column(String(255), default="system", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (
        UniqueConstraint("tenant_id", "id", name="uq_billing_ledger_tenant_id"),
        ForeignKeyConstraint(
            ["tenant_id", "wallet_id"],
            ["billing_wallets.tenant_id", "billing_wallets.id"],
            ondelete="CASCADE",
            name="fk_billing_ledger_wallet",
        ),
        Index("ix_billing_ledger_wallet", "tenant_id", "wallet_id"),
        Index("ix_billing_ledger_created", "tenant_id", "created_at"),
    )
