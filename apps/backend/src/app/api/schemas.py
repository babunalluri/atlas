import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, SecretStr, field_validator, model_validator

from app.agents.settings import AgentSettings
from app.teams.settings import TeamMode, TeamSettings
from app.tools.custom import CUSTOM_TOOL_SPECS
from app.tools.providers import (
    MUTATING_METHODS,
    legacy_http_config,
    validate_provider_config,
)
from app.tools.toolkit_catalog import TOOLKIT_SPECS

TenantUserRole = Literal["tenant_admin", "builder", "end_user", "support_l1", "support_l2"]


class ToolBindingIn(BaseModel):
    tool_key: Literal["web_search", "rest_read", "rest_mutate"] | None = None
    tool_definition_id: uuid.UUID | None = None
    config: dict[str, Any] = Field(default_factory=dict)
    credential_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def exactly_one_source(self) -> "ToolBindingIn":
        if (self.tool_key is None) == (self.tool_definition_id is None):
            raise ValueError("Exactly one of tool_key or tool_definition_id is required")
        if self.tool_definition_id and self.credential_id:
            raise ValueError("Reusable tool credentials are configured on the definition")
        allowed_overrides = {"timeout_seconds"}
        if self.tool_definition_id and set(self.config) - allowed_overrides:
            raise ValueError("Reusable tools only support timeout_seconds binding overrides")
        return self


class CatalogQuery(BaseModel):
    q: str | None = Field(default=None, max_length=200)
    status: Literal["all", "published", "draft"] = "all"
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=25, ge=1, le=100)


class AgentCatalogItemOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    description: str | None = None
    category: str | None = None
    status: str
    model_id: str
    tool_count: int = 0
    # Tools by kind, e.g. {"python": 1, "http": 2}.
    tool_kinds: dict[str, int] = Field(default_factory=dict)
    published_version: int | None = None
    updated_at: datetime


class TeamCatalogItemOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    description: str | None = None
    status: str
    mode: str
    hidden: bool = False
    tool_count: int = 0
    member_count: int = 0
    published_version: int | None = None
    updated_at: datetime


class WorkflowCatalogItemOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    status: str
    mode: str
    step_count: int = 0
    published_version: int | None = None
    updated_at: datetime


class AgentCatalogPageOut(BaseModel):
    items: list[AgentCatalogItemOut]
    total: int
    page: int
    page_size: int


class TeamCatalogPageOut(BaseModel):
    items: list[TeamCatalogItemOut]
    total: int
    page: int
    page_size: int


class WorkflowCatalogPageOut(BaseModel):
    items: list[WorkflowCatalogItemOut]
    total: int
    page: int
    page_size: int


SENSITIVE_HEADER_NAMES = {
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-api-key",
    "api-key",
}


def _validate_json_schema(value: dict[str, Any]) -> dict[str, Any]:
    if not value:
        return {"type": "object", "properties": {}}
    if value.get("type") != "object" or not isinstance(value.get("properties", {}), dict):
        raise ValueError("Schema root must have type 'object' and object properties")
    required = value.get("required", [])
    if not isinstance(required, list) or not all(isinstance(item, str) for item in required):
        raise ValueError("Schema required must be a list of property names")
    if not set(required).issubset(value.get("properties", {})):
        raise ValueError("Every required field must exist in properties")
    allowed_types = {"string", "number", "integer", "boolean", "object", "array"}
    for name, schema in value.get("properties", {}).items():
        if not isinstance(name, str) or not isinstance(schema, dict):
            raise ValueError("Schema properties must map names to schemas")
        if schema.get("type") not in allowed_types:
            raise ValueError(f"Property {name} has an unsupported type")
    return value


class ToolDefinitionBase(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    slug: str = Field(pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$", max_length=100)
    description: str | None = Field(default=None, max_length=4000)
    # Free text that groups tools in the list; blank means none.
    category: str | None = Field(default=None, max_length=100)
    kind: Literal[
        "http",
        "openapi",
        "python_toolkit",
        "custom_python",
        "tenant_python",
        "mcp",
        "rest",
        "webhook",
        # Made and managed by the Integrations page; never created here.
        "integration",
        # Made and managed by the platform's AgentMail page; never created here.
        "agentmail",
    ] = "http"
    # Legacy HTTP fields remain accepted during the compatibility window.
    http_method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] | None = None
    base_url: str | None = Field(default=None, max_length=2048)
    path: str | None = Field(default=None, max_length=2048)
    request_schema: dict[str, Any] = Field(
        default_factory=lambda: {"type": "object", "properties": {}}
    )
    response_description: str | None = Field(default=None, max_length=4000)
    response_schema: dict[str, Any] | None = None
    headers: dict[str, str] = Field(default_factory=dict)
    config: dict[str, Any] = Field(default_factory=dict)
    credential_id: uuid.UUID | None = None
    approval_required: bool = False
    active: bool = True

    @model_validator(mode="before")
    @classmethod
    def normalize_legacy_http(cls, value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        normalized = dict(value)
        if normalized.get("kind", "http") in {"rest", "webhook"}:
            normalized["kind"] = "http"
        if normalized["kind"] == "http":
            # Prefer provider config, but keep accepting the 0003 field shape.
            config = dict(normalized.get("config") or {})
            legacy = legacy_http_config(normalized)
            for key, item in legacy.items():
                if key not in config or config[key] in (None, "", {}, []):
                    config[key] = item
            # Top-level headers/base_url overrides remain authoritative for
            # compatibility callers that still send the flat HTTP shape.
            if "headers" in normalized:
                config["headers"] = normalized["headers"]
            if normalized.get("base_url"):
                config["base_url"] = normalized["base_url"]
            if normalized.get("http_method"):
                config["method"] = normalized["http_method"]
            if "path" in normalized and normalized["path"] is not None:
                config["path"] = normalized["path"]
            if normalized.get("request_schema"):
                config["request_schema"] = normalized["request_schema"]
            normalized["config"] = config
        return normalized

    @model_validator(mode="after")
    def validate_provider(self) -> "ToolDefinitionBase":
        if self.category is not None:
            self.category = " ".join(self.category.split()) or None
        parsed = validate_provider_config(self.kind, self.config)
        self.config = parsed.model_dump(mode="json", exclude_none=True)
        if self.kind == "http":
            self.http_method = self.config["method"]
            self.base_url = self.config["base_url"]
            self.path = self.config.get("path", "")
            self.request_schema = self.config["request_schema"]
            self.response_description = self.config.get("response_description")
            self.response_schema = self.config.get("response_schema")
            self.headers = self.config.get("headers", {})
        if self.kind == "http" and self.config["method"] in MUTATING_METHODS:
            self.approval_required = True
        return self


class ToolDefinitionCreateIn(ToolDefinitionBase):
    @model_validator(mode="after")
    def not_an_integration(self) -> "ToolDefinitionCreateIn":
        if self.kind == "integration":
            raise ValueError("Connected apps' tools come from Integrations: turn the app on there")
        if self.kind == "agentmail":
            raise ValueError("Email inbox tools come from the platform's AgentMail setup")
        return self


class ToolDefinitionUpdateIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=4000)
    # "" clears the category.
    category: str | None = Field(default=None, max_length=100)
    kind: Literal[
        "http", "openapi", "python_toolkit", "custom_python", "tenant_python", "mcp"
    ] | None = None
    http_method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] | None = None
    base_url: str | None = Field(default=None, max_length=2048)
    path: str | None = Field(default=None, max_length=2048)
    request_schema: dict[str, Any] | None = None
    response_description: str | None = Field(default=None, max_length=4000)
    response_schema: dict[str, Any] | None = None
    headers: dict[str, str] | None = None
    config: dict[str, Any] | None = None
    credential_id: uuid.UUID | None = None
    approval_required: bool | None = None
    active: bool | None = None


class ToolDefinitionOut(ToolDefinitionBase):
    id: uuid.UUID
    connection_status: str = "unvalidated"
    last_validated_at: datetime | None = None
    last_validation_error: str | None = None
    published_version_id: uuid.UUID | None = None
    created_at: datetime
    updated_at: datetime


class ToolDefinitionVersionOut(BaseModel):
    id: uuid.UUID
    tool_definition_id: uuid.UUID
    version: int
    status: str
    source_code: str
    dependencies: list[dict[str, Any]]
    capabilities: list[dict[str, Any]]
    settings: dict[str, Any]
    published_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class ToolRestoreIn(BaseModel):
    """Restore a historical editable-Python tool version.

    ``as_draft=False`` (default) pins live published traffic to the snapshot
    (publishing it first when the row is still draft/validated).
    ``as_draft=True`` copies the snapshot into the editable draft without
    changing the live published pointer.
    """

    as_draft: bool = False


class PlatformPythonPackageIn(BaseModel):
    name: str = Field(min_length=1, max_length=100, pattern=r"^[a-z0-9][a-z0-9._-]{0,99}$")
    version: str = Field(min_length=1, max_length=64)
    sha256: str = Field(min_length=64, max_length=64, pattern=r"^[a-fA-F0-9]{64}$")
    active: bool = True


class PlatformPythonPackageUpdateIn(BaseModel):
    sha256: str | None = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[a-fA-F0-9]{64}$"
    )
    active: bool | None = None


class PlatformPythonPackageOut(BaseModel):
    id: uuid.UUID
    name: str
    version: str
    sha256: str
    active: bool
    created_at: datetime
    updated_at: datetime


class ToolProviderCatalogOut(BaseModel):
    key: str
    label: str
    enabled: bool
    remote: bool


class ToolCapabilityOut(BaseModel):
    name: str
    description: str
    approval_required: bool
    input_schema: dict[str, Any]


class ToolValidationOut(BaseModel):
    ok: bool
    message: str
    capabilities: list[ToolCapabilityOut] = Field(default_factory=list)


FrameworkAdapter = Literal[
    "agno", "langgraph", "dspy", "claude_agent_sdk", "antigravity"
]


class AgentCreateIn(BaseModel):
    slug: str
    name: str
    description: str | None = None
    category: str | None = Field(default=None, max_length=100)
    settings: AgentSettings | None = None
    instructions: str = "You are a helpful assistant."
    # Leave out to use the workspace default model.
    model_id: str | None = None
    temperature: float = Field(default=0.2, ge=0, le=2)
    memory_mode: Literal["none", "session", "persistent_user"] = "session"
    tools: list[ToolBindingIn] = Field(default_factory=list)
    knowledge_base_id: uuid.UUID | None = None
    # Several knowledge bases; wins over the older single knowledge_base_id.
    knowledge_base_ids: list[uuid.UUID] | None = Field(default=None, max_length=10)
    framework_adapter: FrameworkAdapter = "agno"
    guardrails: dict[str, bool] | None = None


class AgentUpdateIn(BaseModel):
    # Checked like a new agent's slug: a bad one is a 400.
    slug: str | None = Field(default=None, max_length=100)
    name: str | None = None
    description: str | None = None
    # "" clears the category; leaving it out keeps it.
    category: str | None = Field(default=None, max_length=100)
    settings: AgentSettings | None = None
    instructions: str | None = None
    model_id: str | None = None
    temperature: float | None = Field(default=None, ge=0, le=2)
    memory_mode: Literal["none", "session", "persistent_user"] | None = None
    tools: list[ToolBindingIn] | None = None
    knowledge_base_id: uuid.UUID | None = None
    # [] detaches every knowledge base; leaving it out keeps them.
    knowledge_base_ids: list[uuid.UUID] | None = Field(default=None, max_length=10)
    framework_adapter: FrameworkAdapter | None = None
    guardrails: dict[str, bool] | None = None


class AgentVersionOut(BaseModel):
    id: uuid.UUID
    version: int
    status: str
    instructions: str
    model_id: str
    temperature: float
    memory_mode: str
    framework_adapter: FrameworkAdapter = "agno"
    settings: AgentSettings = Field(default_factory=AgentSettings)
    created_at: datetime


class AgentVersionSummaryOut(BaseModel):
    id: uuid.UUID
    version: int
    status: str
    model_id: str
    is_live: bool
    created_at: datetime


class AgentRestoreIn(BaseModel):
    """Restore a historical agent version.

    ``as_draft=False`` (default) points live traffic at the selected snapshot.
    ``as_draft=True`` clones the snapshot into a new editable draft.
    """

    as_draft: bool = False


class AgentConfigOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    description: str | None
    category: str | None = None
    published_version_id: uuid.UUID | None
    updated_at: datetime
    tools: list[ToolBindingIn] = Field(default_factory=list)
    knowledge_base_id: uuid.UUID | None = None
    knowledge_base_ids: list[uuid.UUID] = Field(default_factory=list)
    framework_adapter: FrameworkAdapter = "agno"
    guardrails: dict[str, bool] = Field(
        default_factory=lambda: {
            "prompt_injection": False,
            "pii_detection": False,
            "openai_moderation": False,
        }
    )
    draft: AgentVersionOut | None = None
    published: AgentVersionOut | None = None


class ChannelBindingIn(BaseModel):
    provider: Literal["slack", "telegram", "whatsapp"]
    credential_id: uuid.UUID
    target_type: Literal["team", "workflow"]
    target_config_id: uuid.UUID
    external_config: dict[str, Any] = Field(default_factory=dict)
    active: bool = True


class ChannelBindingUpdateIn(BaseModel):
    credential_id: uuid.UUID | None = None
    target_type: Literal["team", "workflow"] | None = None
    target_config_id: uuid.UUID | None = None
    external_config: dict[str, Any] | None = None
    active: bool | None = None


class ChannelBindingOut(BaseModel):
    id: uuid.UUID
    # Where the provider must send events for this binding.
    webhook_url: str
    provider: str
    credential_id: uuid.UUID
    target_type: str
    target_config_id: uuid.UUID
    external_config: dict[str, Any]
    active: bool
    created_at: datetime
    updated_at: datetime


class ChannelPersonOut(BaseModel):
    slack_user: str
    name: str
    email: str | None
    # member, no_access, not_a_member, or why Slack gave no email (missing_scope, …)
    status: str
    member_name: str | None
    checked_at: datetime
    last_seen_at: datetime


class TeamCreateIn(BaseModel):
    slug: str
    name: str = Field(min_length=1, max_length=255)
    description: str | None = None
    instructions: str = "Coordinate the team specialists and return one clear answer."
    mode: TeamMode = "coordinate"
    # Leave out to use the workspace default model.
    model_id: str | None = None
    temperature: float = Field(default=0.2, ge=0, le=2)
    member_config_ids: list[uuid.UUID] = Field(default_factory=list)
    tools: list[ToolBindingIn] = Field(default_factory=list)
    settings: TeamSettings | None = None


class TeamUpdateIn(BaseModel):
    # Anyone with the link may chat with it; workspace admins only.
    public_access: bool | None = None
    slug: str | None = Field(
        default=None, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$", max_length=64
    )
    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = None
    instructions: str | None = None
    mode: TeamMode | None = None
    model_id: str | None = None
    temperature: float | None = Field(default=None, ge=0, le=2)
    member_config_ids: list[uuid.UUID] | None = None
    tools: list[ToolBindingIn] | None = None
    settings: TeamSettings | None = None


class TeamMemberOut(BaseModel):
    agent_config_id: uuid.UUID
    agent_version_id: uuid.UUID
    position: int
    name: str
    slug: str
    version: int
    status: str


class TeamVersionOut(BaseModel):
    id: uuid.UUID
    version: int
    status: str
    instructions: str
    mode: str
    model_id: str
    temperature: float
    members: list[TeamMemberOut] = Field(default_factory=list)
    settings: TeamSettings = Field(default_factory=TeamSettings)
    created_at: datetime


class TeamVersionSummaryOut(BaseModel):
    id: uuid.UUID
    version: int
    status: str
    mode: str
    member_count: int
    is_live: bool
    created_at: datetime


class TeamRestoreIn(BaseModel):
    """Restore a historical team version.

    ``as_draft=False`` (default) points live traffic at the selected snapshot.
    ``as_draft=True`` clones the snapshot into a new editable draft.
    """

    as_draft: bool = False


class TeamConfigOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    description: str | None
    published_version_id: uuid.UUID | None
    public_access: bool = False
    updated_at: datetime
    tools: list[ToolBindingIn] = Field(default_factory=list)
    draft: TeamVersionOut | None = None
    published: TeamVersionOut | None = None


class WorkflowStepIn(BaseModel):
    """One flow step.

    ``agent`` / ``team``: ``target_config_id`` is the agent or team.
    ``agents``: ``agent_config_ids`` lists 2–8 agents that run side by side.
    ``tool``: ``target_config_id`` is the tool; ``tool_function`` and
    ``tool_arguments`` say what to call. String arguments may use ``{{input}}``
    (the flow's input) and ``{{previous}}`` (the previous step's output).
    """

    name: str = Field(min_length=1, max_length=255)
    target_type: Literal["agent", "team", "agents", "tool"]
    target_config_id: uuid.UUID | None = None
    agent_config_ids: list[uuid.UUID] = Field(default_factory=list, max_length=8)
    tool_function: str | None = Field(default=None, max_length=120)
    tool_arguments: dict[str, Any] = Field(default_factory=dict)
    condition_expression: str | None = Field(default=None, max_length=1000)

    @model_validator(mode="after")
    def check_target(self) -> "WorkflowStepIn":
        if self.target_type == "agents":
            if len(self.agent_config_ids) < 2:
                raise ValueError("A parallel step needs at least 2 agents")
            self.target_config_id = None
        elif self.target_config_id is None:
            raise ValueError(f"A {self.target_type} step needs target_config_id")
        if self.target_type == "tool":
            if not (self.tool_function or "").strip():
                raise ValueError("A tool step needs tool_function")
            self.tool_function = self.tool_function.strip()  # type: ignore[union-attr]
        return self


class WorkflowCreateIn(BaseModel):
    slug: str = Field(pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$", max_length=100)
    name: str = Field(min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=4000)
    mode: Literal["sequential", "parallel"] = "sequential"
    steps: list[WorkflowStepIn] = Field(default_factory=list)


class WorkflowUpdateIn(BaseModel):
    # Anyone with the link may chat with it; workspace admins only.
    public_access: bool | None = None
    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=4000)
    mode: Literal["sequential", "parallel"] | None = None
    steps: list[WorkflowStepIn] | None = None


class WorkflowStepAgentOut(BaseModel):
    config_id: uuid.UUID
    version_id: uuid.UUID
    name: str
    slug: str
    version: int
    status: str


class WorkflowStepOut(BaseModel):
    id: uuid.UUID
    position: int
    name: str
    target_type: str
    # Empty for ``agents`` steps; for ``tool`` steps the tool (unversioned).
    target_config_id: uuid.UUID | None = None
    target_version_id: uuid.UUID | None = None
    target_name: str = ""
    target_slug: str = ""
    target_version: int = 0
    target_status: str = ""
    agents: list[WorkflowStepAgentOut] = Field(default_factory=list)
    tool_function: str | None = None
    tool_arguments: dict[str, Any] | None = None
    condition_expression: str | None = None


class WorkflowVersionOut(BaseModel):
    id: uuid.UUID
    version: int
    status: str
    mode: str
    steps: list[WorkflowStepOut] = Field(default_factory=list)
    created_at: datetime


class WorkflowVersionSummaryOut(BaseModel):
    id: uuid.UUID
    version: int
    status: str
    mode: str
    step_count: int
    is_live: bool
    created_at: datetime


class WorkflowRestoreIn(BaseModel):
    """Restore a historical workflow version.

    ``as_draft=False`` (default) points live traffic at the selected snapshot.
    ``as_draft=True`` clones the snapshot into a new editable draft.
    """

    as_draft: bool = False


class WorkflowConfigOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    description: str | None
    published_version_id: uuid.UUID | None
    public_access: bool = False
    updated_at: datetime
    draft: WorkflowVersionOut | None = None
    published: WorkflowVersionOut | None = None


class WorkflowAssignmentsIn(BaseModel):
    user_ids: list[str] = Field(default_factory=list, max_length=500)

    @field_validator("user_ids")
    @classmethod
    def validate_user_ids(cls, values: list[str]) -> list[str]:
        normalized = sorted({value.strip() for value in values if value.strip()})
        if any(len(value) > 255 for value in normalized):
            raise ValueError("User IDs must be at most 255 characters")
        return normalized


class WorkflowAssignmentsOut(BaseModel):
    workflow_id: uuid.UUID
    user_ids: list[str] = Field(default_factory=list)


class TenantUserCreateIn(BaseModel):
    """Create by email, with a password or (without one) an invite link."""

    email: str = Field(min_length=3, max_length=320)
    display_name: str = Field(min_length=1, max_length=255)
    phone: str | None = Field(default=None, max_length=40)
    user_id: str | None = Field(
        default=None,
        max_length=255,
        description="Optional manual override (dev/auth-disabled only).",
    )
    password: SecretStr | None = Field(default=None, min_length=1, max_length=256)
    password_confirm: SecretStr | None = Field(default=None, max_length=256)
    role: TenantUserRole = "end_user"
    is_active: bool = True
    timezone: str = Field(default="UTC", max_length=100)
    department_id: uuid.UUID | None = None
    designation: str = Field(default="", max_length=120)
    workflow_ids: list[uuid.UUID] = Field(default_factory=list, max_length=500)
    team_ids: list[uuid.UUID] = Field(default_factory=list, max_length=500)
    wing_ids: list[uuid.UUID] = Field(default_factory=list, max_length=500)

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        from app.core.timezones import normalize_timezone

        return normalize_timezone(value)

    @field_validator("display_name")
    @classmethod
    def strip_display_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Value is required")
        return cleaned

    @field_validator("user_id")
    @classmethod
    def strip_user_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if "@" not in cleaned:
            raise ValueError("A valid email is required")
        return cleaned

    @field_validator("phone")
    @classmethod
    def normalize_phone(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @model_validator(mode="after")
    def passwords_match(self) -> "TenantUserCreateIn":
        if self.password is None:
            return self
        from app.auth.identity_admin import validate_password

        confirm = (
            self.password_confirm.get_secret_value()
            if self.password_confirm is not None
            else None
        )
        validate_password(self.password.get_secret_value(), confirm=confirm)
        return self


class TenantUserPasswordIn(BaseModel):
    password: SecretStr = Field(min_length=1, max_length=256)
    password_confirm: SecretStr | None = Field(default=None, max_length=256)

    @model_validator(mode="after")
    def passwords_match(self) -> "TenantUserPasswordIn":
        from app.auth.identity_admin import validate_password

        confirm = (
            self.password_confirm.get_secret_value()
            if self.password_confirm is not None
            else None
        )
        validate_password(self.password.get_secret_value(), confirm=confirm)
        return self


class TenantUserPasswordChangeIn(BaseModel):
    current_password: SecretStr = Field(min_length=1, max_length=256)
    new_password: SecretStr = Field(min_length=1, max_length=256)
    new_password_confirm: SecretStr | None = Field(default=None, max_length=256)

    @model_validator(mode="after")
    def passwords_match(self) -> "TenantUserPasswordChangeIn":
        from app.auth.identity_admin import validate_password

        confirm = (
            self.new_password_confirm.get_secret_value()
            if self.new_password_confirm is not None
            else None
        )
        validate_password(self.new_password.get_secret_value(), confirm=confirm)
        return self


class TenantUserUpdateIn(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=255)
    email: str | None = Field(default=None, max_length=320)
    phone: str | None = Field(default=None, max_length=40)
    role: TenantUserRole | None = None
    is_active: bool | None = None
    timezone: str | None = Field(default=None, max_length=100)
    # department_id: send null to clear it; leave it out to keep it.
    department_id: uuid.UUID | None = None
    designation: str | None = Field(default=None, max_length=120)
    workflow_ids: list[uuid.UUID] | None = Field(default=None, max_length=500)
    team_ids: list[uuid.UUID] | None = Field(default=None, max_length=500)
    wing_ids: list[uuid.UUID] | None = Field(default=None, max_length=500)
    password: SecretStr | None = Field(default=None, min_length=1, max_length=256)
    password_confirm: SecretStr | None = Field(default=None, max_length=256)

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str | None) -> str | None:
        if value is None:
            return None
        from app.core.timezones import normalize_timezone

        return normalize_timezone(value)

    @field_validator("display_name")
    @classmethod
    def strip_display_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("display_name is required")
        return cleaned

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip().lower()
        if not cleaned:
            return None
        if "@" not in cleaned:
            raise ValueError("A valid email is required")
        return cleaned

    @field_validator("phone")
    @classmethod
    def normalize_phone(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @model_validator(mode="after")
    def passwords_match(self) -> "TenantUserUpdateIn":
        if self.password is None:
            return self
        from app.auth.identity_admin import validate_password

        confirm = (
            self.password_confirm.get_secret_value()
            if self.password_confirm is not None
            else None
        )
        validate_password(self.password.get_secret_value(), confirm=confirm)
        return self


class SignInLinkOut(BaseModel):
    url: str
    expires_at: datetime
    emailed: bool


class TenantUserOut(BaseModel):
    id: uuid.UUID
    user_id: str
    display_name: str
    email: str | None
    phone: str | None = None
    role: str
    is_active: bool
    timezone: str = "UTC"
    department_id: uuid.UUID | None = None
    department_name: str | None = None
    designation: str = ""
    # active | pending (invited, has never signed in) | disabled
    status: str = "active"
    last_login_at: datetime | None = None
    invite_pending: bool = False
    temporary_password: str | None = None
    sign_in_url: str | None = None
    workflow_ids: list[uuid.UUID] = Field(default_factory=list)
    team_ids: list[uuid.UUID] = Field(default_factory=list)
    wing_ids: list[uuid.UUID] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class EndCustomerOut(BaseModel):
    """Verified public customer (OTP / inbound email), not Clerk staff."""

    id: uuid.UUID
    email: str
    display_name: str
    email_verified_at: datetime | None
    is_active: bool
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime
    updated_at: datetime


class EndCustomerUpdateIn(BaseModel):
    display_name: str | None = Field(default=None, max_length=255)
    is_active: bool | None = None
    metadata: dict[str, Any] | None = None

    @field_validator("display_name")
    @classmethod
    def strip_display_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value.strip()


class KnowledgeSourceOut(BaseModel):
    id: uuid.UUID
    knowledge_base_id: uuid.UUID
    kind: str
    uri: str
    status: str
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime
    updated_at: datetime


class KnowledgeIngestUrlIn(BaseModel):
    url: str = Field(min_length=8, max_length=4000)


class KnowledgeIngestS3In(BaseModel):
    uri: str = Field(min_length=4, max_length=4000)


class KnowledgeIngestGithubIn(BaseModel):
    repo: str = Field(min_length=3, max_length=255, description="owner/name")
    path: str = Field(min_length=1, max_length=1000)
    ref: str = Field(default="main", min_length=1, max_length=255)
    credential_id: uuid.UUID | None = None


class ApprovalOut(BaseModel):
    id: uuid.UUID
    tool_name: str
    status: str
    redacted_arguments: dict[str, Any]
    resolved_by: str | None
    decision_reason: str | None = None
    session_id: str | None = None
    run_id: str | None = None
    continuation_error: str | None = None
    expires_at: datetime | None = None
    created_at: datetime


class ApprovalResolveIn(BaseModel):
    approved: bool
    reason: str | None = Field(default=None, max_length=1000)

    @model_validator(mode="after")
    def rejection_requires_reason(self) -> "ApprovalResolveIn":
        if not self.approved and not (self.reason or "").strip():
            raise ValueError("A rejection reason is required")
        return self


TOOLKIT_CREDENTIAL_PROVIDERS = {
    credential.provider for spec in TOOLKIT_SPECS for credential in spec.credentials
}
CUSTOM_CREDENTIAL_PROVIDERS = {
    spec.credential_provider for spec in CUSTOM_TOOL_SPECS if spec.credential_provider
}
CREDENTIAL_PROVIDERS = {
    "openai",
    "anthropic",
    "groq",
    "moonshot",
    "nvidia",
    "gemini",
    "rest_api",
} | TOOLKIT_CREDENTIAL_PROVIDERS | CUSTOM_CREDENTIAL_PROVIDERS


class CredentialCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    provider: str = Field(min_length=1, max_length=100)
    value: str = Field(min_length=1, max_length=16_384)

    @field_validator("provider")
    @classmethod
    def validate_provider(cls, value: str) -> str:
        if value not in CREDENTIAL_PROVIDERS:
            raise ValueError("Unsupported credential provider")
        return value


class CredentialOut(BaseModel):
    id: uuid.UUID
    name: str
    provider: str
    key_version: str
    created_at: datetime


ServiceAccountRole = Literal["end_user", "builder", "tenant_admin"]
KeyRole = Literal["end_user", "builder", "support_l1", "support_l2", "tenant_admin"]


class ServiceAccountCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    role: ServiceAccountRole = "end_user"
    department_id: uuid.UUID | None = None
    purpose: str = Field(default="", max_length=500)
    wing_ids: list[uuid.UUID] = Field(default_factory=list, max_length=200)

    @field_validator("name", "purpose")
    @classmethod
    def strip_text(cls, value: str) -> str:
        return value.strip()


class ServiceAccountUpdateIn(BaseModel):
    """Only the fields sent change; ``department_id: null`` clears the department."""

    name: str | None = Field(default=None, min_length=1, max_length=120)
    role: ServiceAccountRole | None = None
    department_id: uuid.UUID | None = None
    purpose: str | None = Field(default=None, max_length=500)
    is_active: bool | None = None
    wing_ids: list[uuid.UUID] | None = Field(default=None, max_length=200)


class ServiceAccountOut(BaseModel):
    id: uuid.UUID
    name: str
    handle: str
    role: str
    department_id: uuid.UUID | None
    department_name: str | None
    purpose: str
    is_active: bool
    keys: int
    active_keys: int
    last_used_at: datetime | None
    wing_ids: list[uuid.UUID]
    created_by: str
    created_at: datetime


class ApiKeyCreateIn(BaseModel):
    kind: Literal["personal", "service_account"] = "personal"
    service_account_id: uuid.UUID | None = None
    description: str = Field(min_length=1, max_length=255)
    role: KeyRole = "end_user"
    read_only: bool = False
    mcp: bool = False
    # Empty: the key never expires.
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)

    @field_validator("description")
    @classmethod
    def strip_description(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Description is required")
        return value

    @model_validator(mode="after")
    def account_for_service_keys(self) -> "ApiKeyCreateIn":
        if self.kind == "service_account" and self.service_account_id is None:
            raise ValueError("Choose the service account this key acts as")
        if self.kind == "personal":
            self.service_account_id = None
        return self


class ApiKeyUpdateIn(BaseModel):
    """Only the fields sent change; ``expires_at: null`` makes the key never expire."""

    description: str | None = Field(default=None, min_length=1, max_length=255)
    role: KeyRole | None = None
    read_only: bool | None = None
    mcp: bool | None = None
    expires_at: datetime | None = None
    is_active: bool | None = None

    @field_validator("expires_at")
    @classmethod
    def future_expiry(cls, value: datetime | None) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None:
            raise ValueError("expires_at must include a timezone")
        if value <= datetime.now(value.tzinfo):
            raise ValueError("The expiry must be in the future")
        return value


class ApiKeyExtendIn(BaseModel):
    days: int = Field(default=30, ge=1, le=3650)


class ApiKeyOut(BaseModel):
    id: uuid.UUID
    description: str
    key_prefix: str
    subject_type: str
    subject_id: str
    acts_as: str
    acts_as_detail: str
    subject_found: bool
    role: str
    allowed_roles: list[str]
    read_only: bool
    mcp: bool
    expires_at: datetime | None
    status: Literal["active", "inactive", "expired"]
    last_used_at: datetime | None
    created_by: str
    created_at: datetime


class ApiKeyCreatedOut(ApiKeyOut):
    key: str


class ApiKeySubjectOut(BaseModel):
    kind: Literal["personal", "service_account"]
    id: str
    name: str
    allowed_roles: list[str]
    is_active: bool = True


class TenantOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    branding: dict[str, Any]


class TraceSummaryOut(BaseModel):
    session_id: str
    agent_id: str
    spans: list[dict[str, Any]]
