from __future__ import annotations

import inspect
import json
import re
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from importlib import import_module
from types import MappingProxyType
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit

import yaml
from jsonschema import ValidationError as JsonSchemaValidationError
from jsonschema import validate as validate_json
from pydantic import BaseModel, Field, TypeAdapter, field_validator, model_validator

from app.tools.custom import CUSTOM_TOOL_BY_KEY, public_custom_tool_catalog
from app.tools.custom.base import CustomToolContext
from app.tools.registry import SafeRestClient, approval, build_definition_tool
from app.tools.toolkit_catalog import (
    TOOLKIT_BY_KEY,
    ToolkitSpec,
    public_toolkit_catalog,
    toolkit_availability,
)

MAX_DOCUMENT_BYTES = 1_000_000
MAX_TOOLS = 100
SAFE_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,99}$")
MUTATING_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
DESTRUCTIVE_NAME_PARTS = {
    "create",
    "delete",
    "execute",
    "publish",
    "remove",
    "send",
    "update",
    "upload",
    "write",
}


READ_ONLY_VERBS = {
    "analyse",
    "analyze",
    "browse",
    "calculate",
    "check",
    "count",
    "describe",
    "download",
    "explain",
    "extract",
    "fetch",
    "find",
    "get",
    "list",
    "lookup",
    "query",
    "read",
    "retrieve",
    "search",
    "show",
    "summarise",
    "summarize",
    "view",
}


class ProviderValidationError(ValueError):
    pass


class Capability(BaseModel):
    name: str
    description: str = ""
    approval_required: bool = False
    input_schema: dict[str, Any] = Field(default_factory=dict)


class ConnectionResult(BaseModel):
    ok: bool
    message: str
    capabilities: list[Capability] = Field(default_factory=list)


class HttpConfig(BaseModel):
    base_url: str = Field(max_length=2048)
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] = "GET"
    path: str = Field(default="", max_length=2048)
    request_schema: dict[str, Any] = Field(
        default_factory=lambda: {"type": "object", "properties": {}}
    )
    response_description: str | None = Field(default=None, max_length=4000)
    response_schema: dict[str, Any] | None = None
    headers: dict[str, str] = Field(default_factory=dict)
    credential_header: str = "Authorization"
    credential_prefix: str = "Bearer "
    timeout_seconds: float = Field(default=10, ge=1, le=30)

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        _validate_remote_url(value)
        parsed = urlsplit(value)
        if parsed.query or parsed.fragment:
            raise ValueError("base_url cannot contain query parameters or a fragment")
        return value.rstrip("/")

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        if "://" in value or value.startswith("//") or ".." in value.split("/"):
            raise ValueError("path must be relative and cannot contain traversal")
        return value

    @field_validator("headers")
    @classmethod
    def validate_headers(cls, value: dict[str, str]) -> dict[str, str]:
        _validate_headers(value)
        return value

    @field_validator("request_schema")
    @classmethod
    def validate_request_schema(cls, value: dict[str, Any]) -> dict[str, Any]:
        _validate_object_schema(value)
        return value


class OpenAPIConfig(BaseModel):
    source_url: str | None = Field(default=None, max_length=2048)
    document: str | dict[str, Any] | None = None
    allowed_operations: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    base_url_override: str | None = Field(default=None, max_length=2048)
    headers: dict[str, str] = Field(default_factory=dict)
    credential_header: str = "Authorization"
    credential_prefix: str = "Bearer "
    timeout_seconds: float = Field(default=10, ge=1, le=30)

    @model_validator(mode="after")
    def exactly_one_source(self) -> OpenAPIConfig:
        if (self.source_url is None) == (self.document is None):
            raise ValueError("Exactly one of source_url or document is required")
        if self.source_url:
            _validate_remote_url(self.source_url)
        if self.base_url_override:
            _validate_remote_url(self.base_url_override)
        if len(set(self.allowed_operations)) != len(self.allowed_operations):
            raise ValueError("allowed_operations cannot contain duplicates")
        for operation in self.allowed_operations:
            if not SAFE_NAME.fullmatch(operation):
                raise ValueError(f"Invalid operation name: {operation}")
        _validate_headers(self.headers)
        if isinstance(self.document, str) and len(self.document.encode()) > MAX_DOCUMENT_BYTES:
            raise ValueError("OpenAPI document is too large")
        return self


class PythonToolkitConfig(BaseModel):
    toolkit: str
    options: dict[str, Any] = Field(default_factory=dict)
    include_tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    destructive_tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)

    @model_validator(mode="after")
    def safe_options(self) -> PythonToolkitConfig:
        spec = TOOLKIT_BY_KEY.get(self.toolkit)
        if spec is None or not spec.exposed or spec.tier == "blocked":
            raise ValueError("Toolkit is not in the Atlas allowlist")
        unknown = set(self.options) - set(spec.options)
        if unknown:
            raise ValueError(f"Unsupported options for {self.toolkit}: {sorted(unknown)}")
        for name, value in self.options.items():
            schema = spec.options[name]
            if schema.get("type") == "integer":
                if not isinstance(value, int):
                    raise ValueError(f"{name} must be an integer")
                if value < schema.get("minimum", value) or value > schema.get("maximum", value):
                    raise ValueError(
                        f"{name} must be between {schema.get('minimum')} and "
                        f"{schema.get('maximum')}"
                    )
        return self


class CustomPythonConfig(BaseModel):
    custom_tool: str
    settings: dict[str, Any] = Field(default_factory=dict)
    include_tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    destructive_tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)

    @model_validator(mode="after")
    def registered_source_only(self) -> CustomPythonConfig:
        spec = CUSTOM_TOOL_BY_KEY.get(self.custom_tool)
        if spec is None:
            raise ValueError("Custom Python tool is not in the source-controlled registry")
        unknown_settings = set(self.settings) - set(spec.settings_model.model_fields)
        if unknown_settings:
            raise ValueError(
                f"Unsupported settings for {self.custom_tool}: "
                f"{sorted(unknown_settings)}"
            )
        parsed_settings = spec.settings_model.model_validate(self.settings)
        self.settings = parsed_settings.model_dump(mode="json", exclude_none=True)
        available = {capability.name for capability in spec.capabilities}
        for name in self.include_tools + self.destructive_tools:
            if name not in available:
                raise ValueError(f"Unknown custom tool capability: {name}")
        if len(set(self.include_tools)) != len(self.include_tools):
            raise ValueError("include_tools cannot contain duplicates")
        if len(set(self.destructive_tools)) != len(self.destructive_tools):
            raise ValueError("destructive_tools cannot contain duplicates")
        return self


class TenantPythonCapability(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    description: str = Field(default="", max_length=2000)
    mutating: bool = False
    input_schema: dict[str, Any] = Field(
        default_factory=lambda: {"type": "object", "properties": {}}
    )

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        if not re.fullmatch(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$", value):
            raise ValueError(f"Invalid capability name: {value}")
        return value


class TenantPythonDependency(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    version: str = Field(min_length=1, max_length=64)


class TenantPythonConfig(BaseModel):
    source_code: str = Field(min_length=1, max_length=80_000)
    dependencies: list[TenantPythonDependency] = Field(default_factory=list, max_length=50)
    capabilities: list[TenantPythonCapability] = Field(default_factory=list, max_length=MAX_TOOLS)
    settings: dict[str, Any] = Field(default_factory=dict)
    template: str | None = Field(default=None, max_length=64)
    version_status: Literal["draft", "validated", "published"] = "draft"
    # Functions that need human approval (and may make write calls). Kept on
    # the config so the flags survive saves that re-read functions from source;
    # names no longer in the source are dropped.
    approval_functions: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)

    @model_validator(mode="after")
    def validate_source_and_caps(self) -> TenantPythonConfig:
        from app.tools.sandbox.validator import (
            SandboxValidationError,
            discover_capability_specs,
        )

        try:
            discovered_specs = discover_capability_specs(self.source_code)
        except SandboxValidationError as exc:
            raise ValueError(str(exc)) from exc
        by_name = {item["name"]: item for item in discovered_specs}
        discovered = set(by_name)
        if not self.capabilities:
            self.capabilities = [
                TenantPythonCapability(
                    name=spec["name"],
                    description=str(spec.get("description") or spec["name"]),
                    input_schema=dict(
                        spec.get("input_schema")
                        or {"type": "object", "properties": {}}
                    ),
                )
                for spec in sorted(discovered_specs, key=lambda row: row["name"])
            ]
        else:
            # Fill empty schemas/descriptions from AST so Agno tool call
            # validation accepts real method parameters (query, ticket_id, …).
            enriched: list[TenantPythonCapability] = []
            for item in self.capabilities:
                spec = by_name.get(item.name) or {}
                schema = item.input_schema or {}
                props = schema.get("properties") if isinstance(schema, dict) else None
                if not props:
                    schema = dict(
                        spec.get("input_schema")
                        or {"type": "object", "properties": {}}
                    )
                description = item.description or str(
                    spec.get("description") or item.name.replace("_", " ")
                )
                enriched.append(
                    item.model_copy(
                        update={"input_schema": schema, "description": description}
                    )
                )
            self.capabilities = enriched
        declared = {item.name for item in self.capabilities}
        missing = declared - discovered
        if missing:
            raise ValueError(
                "Declared capabilities missing from source: " + ", ".join(sorted(missing))
            )
        if len(declared) != len(self.capabilities):
            raise ValueError("capabilities cannot contain duplicates")
        flagged = set(self.approval_functions)
        self.capabilities = [
            item.model_copy(update={"mutating": True}) if item.name in flagged else item
            for item in self.capabilities
        ]
        self.approval_functions = sorted(item.name for item in self.capabilities if item.mutating)
        return self


class MCPConfig(BaseModel):
    transport: Literal["streamable-http", "sse"] = "streamable-http"
    url: str = Field(max_length=2048)
    include_tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    exclude_tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    destructive_tools: list[str] = Field(default_factory=list, max_length=MAX_TOOLS)
    credential_header: str = "Authorization"
    credential_prefix: str = "Bearer "
    timeout_seconds: int = Field(default=10, ge=1, le=30)

    @model_validator(mode="after")
    def validate_mcp(self) -> MCPConfig:
        _validate_remote_url(self.url)
        if set(self.include_tools) & set(self.exclude_tools):
            raise ValueError("A tool cannot be both included and excluded")
        for name in self.include_tools + self.exclude_tools + self.destructive_tools:
            if not SAFE_NAME.fullmatch(name):
                raise ValueError(f"Invalid MCP tool name: {name}")
        _validate_credential_header(self.credential_header)
        return self


class AgentMailConfig(BaseModel):
    """An AgentMail inbox's tools; made and managed by the platform's AgentMail page."""

    inbox: uuid.UUID


class IntegrationConfig(BaseModel):
    """A connected app's tools (app.integrations); managed by the Integrations page."""

    integration: str = Field(max_length=32)

    @field_validator("integration")
    @classmethod
    def known_integration(cls, value: str) -> str:
        from app.integrations.catalog import get_spec

        if get_spec(value) is None:
            raise ValueError(f"Unknown integration: {value}")
        return value


PROVIDER_CONFIG_ADAPTERS: dict[str, TypeAdapter[Any]] = {
    "http": TypeAdapter(HttpConfig),
    "openapi": TypeAdapter(OpenAPIConfig),
    "python_toolkit": TypeAdapter(PythonToolkitConfig),
    "custom_python": TypeAdapter(CustomPythonConfig),
    "tenant_python": TypeAdapter(TenantPythonConfig),
    "mcp": TypeAdapter(MCPConfig),
    "integration": TypeAdapter(IntegrationConfig),
    "agentmail": TypeAdapter(AgentMailConfig),
}


def validate_provider_config(provider: str, config: Mapping[str, Any]) -> BaseModel:
    adapter = PROVIDER_CONFIG_ADAPTERS.get(provider)
    if adapter is None:
        raise ProviderValidationError(f"Unsupported tool provider: {provider}")
    try:
        return adapter.validate_python(dict(config))
    except ValueError as exc:
        raise ProviderValidationError(str(exc)) from exc


def _name_words(name: str) -> list[str]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    return [word for word in re.split(r"[^a-z0-9]+", spaced.lower()) if word]


def is_destructive_name(name: str) -> bool:
    return bool(set(_name_words(name)) & DESTRUCTIVE_NAME_PARTS)


def is_read_only_name(name: str) -> bool:
    """A name that reads as a lookup: it starts with a read verb and has no write word.

    Used where a tool can change things in the outside world (toolkits with side
    effects, MCP servers): everything that doesn't look like a lookup asks for
    approval, rather than only names that look destructive. ``close_issue``,
    ``email_user`` or ``cancel_booking`` therefore wait for a person.
    """
    words = _name_words(name)
    return bool(words) and words[0] in READ_ONLY_VERBS and not is_destructive_name(name)


# Toolkit options that say where the toolkit connects (with the tenant's credential).
URL_OPTIONS = frozenset({"base_url", "server_url", "url", "endpoint", "host"})


def toolkit_option_urls(options: Mapping[str, Any]) -> list[str]:
    """The addresses a toolkit's options point it at; a bare host means https."""
    urls = []
    for name, value in options.items():
        if name in URL_OPTIONS and isinstance(value, str) and value.strip():
            text = value.strip()
            urls.append(text if "://" in text else f"https://{text}")
    return urls


def needs_approval(name: str, *, side_effects: bool, destructive_tools: list[str]) -> bool:
    if name in destructive_tools or is_destructive_name(name):
        return True
    return side_effects and not is_read_only_name(name)


@dataclass(slots=True)
class ProviderBuildContext:
    client: SafeRestClient
    prefix: str
    headers: dict[str, str]
    approval_required: bool
    credential_provider: str | None = None
    credential_value: str | None = None
    tenant_id: str | None = None
    user_vault: dict[str, str] | None = None
    # The org's secrets and variables (and platform values shared with org code).
    org_values: dict[str, str] | None = None
    # For the platform's own (source-controlled) tools: the Platform Secrets they receive.
    platform_values: dict[str, str] | None = None
    # For "agentmail" tools: the inbox and its API key (app.agentmail.InboxAccess).
    agentmail: Any = None
    # For "integration" tools: fetches the running person's token when a tool runs.
    integration_access: Any = None
    # Who is running the tool, and which tool (for editable Python's self.storage).
    tool_id: str | None = None
    user_id: str | None = None


class ToolProvider(Protocol):
    key: str
    label: str

    def validate_config(self, config: Mapping[str, Any]) -> BaseModel: ...

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult: ...

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]: ...

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]: ...

    def redact_config(self, config: Mapping[str, Any]) -> dict[str, Any]: ...


class BaseProvider:
    key = ""
    label = ""

    def validate_config(self, config: Mapping[str, Any]) -> BaseModel:
        return validate_provider_config(self.key, config)

    def redact_config(self, config: Mapping[str, Any]) -> dict[str, Any]:
        # Provider config never contains credential values. Keep a defensive
        # redaction in case a legacy row predates schema validation.
        return {
            key: (
                "[redacted]"
                if any(part in key.lower() for part in ("secret", "token", "password"))
                else value
            )
            for key, value in config.items()
        }


class HttpProvider(BaseProvider):
    key = "http"
    label = "HTTP Request"

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        parsed = HttpConfig.model_validate(config)
        await client.validate_url(parsed.base_url)
        return [
            Capability(
                name="request",
                description=parsed.response_description or f"{parsed.method} {parsed.path}",
                approval_required=parsed.method in MUTATING_METHODS,
                input_schema=parsed.request_schema,
            )
        ]

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        capabilities = await self.enumerate_tools(config, client, headers)
        return ConnectionResult(
            ok=True, message="Target URL passed outbound safety checks", capabilities=capabilities
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        parsed = HttpConfig.model_validate(config)
        headers = parsed.headers | context.headers
        return [
            build_definition_tool(
                context.client,
                name=context.prefix,
                description=parsed.response_description or f"Call {parsed.method} {parsed.path}",
                method=parsed.method,
                base_url=parsed.base_url,
                path_template=parsed.path,
                request_schema=parsed.request_schema,
                headers=headers,
                approval_required=context.approval_required,
            )
        ]


class OpenAPIProvider(BaseProvider):
    key = "openapi"
    label = "OpenAPI"

    async def _document(self, parsed: OpenAPIConfig, client: SafeRestClient) -> dict[str, Any]:
        raw: str | dict[str, Any]
        if parsed.source_url:
            response = await client.request("GET", parsed.source_url)
            raw = response["body"]
        else:
            assert parsed.document is not None
            raw = parsed.document
        if isinstance(raw, str):
            if len(raw.encode()) > MAX_DOCUMENT_BYTES:
                raise ProviderValidationError("OpenAPI document is too large")
            try:
                document = yaml.safe_load(raw)
            except yaml.YAMLError as exc:
                raise ProviderValidationError("OpenAPI document is not valid JSON/YAML") from exc
        else:
            document = raw
        if not isinstance(document, dict) or not str(document.get("openapi", "")).startswith("3."):
            raise ProviderValidationError("Only OpenAPI 3.x documents are supported")
        if len(document.get("paths", {})) > MAX_TOOLS:
            raise ProviderValidationError("OpenAPI document contains too many paths")
        return document

    async def _operations(
        self, parsed: OpenAPIConfig, client: SafeRestClient
    ) -> list[tuple[Capability, str, str, dict[str, Any], str]]:
        document = await self._document(parsed, client)
        servers = document.get("servers") or []
        base_url = parsed.base_url_override
        if not base_url and servers and isinstance(servers[0], dict):
            base_url = servers[0].get("url")
        if not isinstance(base_url, str):
            raise ProviderValidationError("OpenAPI document must define an absolute server URL")
        await client.validate_url(base_url)
        operations: list[tuple[Capability, str, str, dict[str, Any], str]] = []
        for path, path_item in document.get("paths", {}).items():
            if not isinstance(path, str) or not isinstance(path_item, dict):
                continue
            for method in ("get", "post", "put", "patch", "delete"):
                operation = path_item.get(method)
                if not isinstance(operation, dict):
                    continue
                operation_id = operation.get("operationId")
                if not isinstance(operation_id, str) or not SAFE_NAME.fullmatch(operation_id):
                    continue
                request_schema = _openapi_request_schema(path_item, operation)
                capability = Capability(
                    name=operation_id,
                    description=str(operation.get("description") or operation.get("summary") or ""),
                    approval_required=method.upper() in MUTATING_METHODS,
                    input_schema=request_schema,
                )
                operations.append((capability, method.upper(), path, request_schema, base_url))
                if len(operations) > MAX_TOOLS:
                    raise ProviderValidationError("OpenAPI document contains too many operations")
        return operations

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        parsed = OpenAPIConfig.model_validate(config)
        return [item[0] for item in await self._operations(parsed, client)]

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        capabilities = await self.enumerate_tools(config, client, headers)
        return ConnectionResult(
            ok=True,
            message=f"Validated OpenAPI document with {len(capabilities)} reviewable operations",
            capabilities=capabilities,
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        parsed = OpenAPIConfig.model_validate(config)
        if not parsed.allowed_operations:
            raise ProviderValidationError("Select at least one reviewed OpenAPI operation")
        selected = set(parsed.allowed_operations)
        operations = await self._operations(parsed, context.client)
        available = {item[0].name for item in operations}
        if not selected <= available:
            raise ProviderValidationError("Selected OpenAPI operation no longer exists")
        headers = parsed.headers | context.headers
        tools: list[Any] = []
        for capability, method, path, request_schema, base_url in operations:
            if capability.name not in selected:
                continue
            tools.append(
                build_definition_tool(
                    context.client,
                    name=_safe_callable_name(capability.name),
                    description=capability.description,
                    method=method,
                    base_url=base_url,
                    path_template=path,
                    request_schema=request_schema,
                    headers=headers,
                    approval_required=context.approval_required or capability.approval_required,
                )
            )
        return tools


class PythonToolkitProvider(BaseProvider):
    key = "python_toolkit"
    label = "Python Toolkit"

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        parsed = PythonToolkitConfig.model_validate(config)
        spec = TOOLKIT_BY_KEY[parsed.toolkit]
        available, reason = toolkit_availability(spec)
        if not available:
            raise ProviderValidationError(reason or "Toolkit is unavailable")
        if spec.credentials:
            return [
                Capability(
                    name="credential_gated",
                    description=(
                        "Capabilities load only after the matching tenant credential is supplied."
                    ),
                    approval_required=spec.side_effects,
                )
            ]
        toolkit = _instantiate_toolkit(spec, parsed.options, None)
        return _toolkit_capabilities(toolkit, spec)

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        capabilities = await self.enumerate_tools(config, client, headers)
        spec = TOOLKIT_BY_KEY[PythonToolkitConfig.model_validate(config).toolkit]
        return ConnectionResult(
            ok=True,
            message=(
                "Allowlisted toolkit is installed; a matching tenant credential is required"
                if spec.credentials
                else "Allowlisted server-side toolkit is available"
            ),
            capabilities=capabilities,
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        parsed = PythonToolkitConfig.model_validate(config)
        spec = TOOLKIT_BY_KEY[parsed.toolkit]
        available, reason = toolkit_availability(spec)
        if not available:
            raise ProviderValidationError(reason or "Toolkit is unavailable")
        credential_value: str | None = None
        if spec.credentials:
            required = spec.credentials[0]
            if context.credential_value is None:
                raise ProviderValidationError(
                    f"{spec.label} requires a {required.provider} tenant credential"
                )
            if context.credential_provider != required.provider:
                raise ProviderValidationError(
                    f"{spec.label} requires credential provider '{required.provider}'"
                )
            credential_value = context.credential_value
        # The credential goes wherever these options point: only allowed,
        # public https hosts (checked again here for tools saved earlier).
        for url in toolkit_option_urls(parsed.options):
            await context.client.validate_url(url)
        toolkit = _instantiate_toolkit(spec, parsed.options, credential_value)
        include = set(parsed.include_tools)
        if include:
            toolkit.functions = {
                name: function for name, function in toolkit.functions.items() if name in include
            }
            # Async runs read async_functions; filter them the same way.
            toolkit.async_functions = {
                name: function
                for name, function in getattr(toolkit, "async_functions", {}).items()
                if name in include
            }
        _mark_toolkit_approvals(
            toolkit,
            context.approval_required,
            parsed.destructive_tools,
            side_effects=spec.side_effects,
        )
        return [toolkit]


class CustomPythonProvider(BaseProvider):
    key = "custom_python"
    label = "Custom Python"

    async def _capabilities(
        self,
        parsed: CustomPythonConfig,
        client: SafeRestClient,
    ) -> list[Capability]:
        spec = CUSTOM_TOOL_BY_KEY[parsed.custom_tool]
        settings = spec.settings_model.model_validate(parsed.settings)
        for field_name in spec.url_fields:
            value = getattr(settings, field_name, None)
            if not isinstance(value, str):
                raise ProviderValidationError(
                    f"Registered URL field is missing: {field_name}"
                )
            await client.validate_url(value)
        selected = set(parsed.include_tools)
        return [
            Capability(
                name=item.name,
                description=item.description,
                input_schema=item.input_schema,
                approval_required=item.mutating
                or item.name in parsed.destructive_tools,
            )
            for item in spec.capabilities
            if not selected or item.name in selected
        ]

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        del headers
        parsed = CustomPythonConfig.model_validate(config)
        return await self._capabilities(parsed, client)

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        capabilities = await self.enumerate_tools(config, client, headers)
        return ConnectionResult(
            ok=True,
            message=(
                "Source-controlled tool is registered and all configured URLs "
                "passed outbound safety checks"
            ),
            capabilities=capabilities,
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        parsed = CustomPythonConfig.model_validate(config)
        spec = CUSTOM_TOOL_BY_KEY[parsed.custom_tool]
        if spec.credential_provider:
            if context.credential_value is None:
                raise ProviderValidationError(
                    f"{spec.label} requires a {spec.credential_provider} tenant credential"
                )
            if context.credential_provider != spec.credential_provider:
                raise ProviderValidationError(
                    f"{spec.label} requires credential provider "
                    f"'{spec.credential_provider}'"
                )
        capabilities = await self._capabilities(parsed, context.client)
        capability_by_name = {item.name: item for item in capabilities}
        settings = spec.settings_model.model_validate(parsed.settings)
        built = spec.build(
            CustomToolContext(
                client=context.client,
                settings=settings,
                credential_value=context.credential_value,
                pv=MappingProxyType(dict(context.platform_values or {})),
            )
        )
        functions: list[Any] = []
        for function in built:
            old_name = function.__name__
            capability = capability_by_name.get(old_name)
            if capability is None:
                if parsed.include_tools:
                    continue
                raise ProviderValidationError(
                    f"Custom builder returned unregistered capability: {old_name}"
                )
            # Keep capability names as exposed tool names so agent instructions
            # that say get_ticket / search_tickets match request.tools.
            function.__name__ = _safe_callable_name(old_name)
            if context.approval_required or capability.approval_required:
                function = approval(function)
            functions.append(function)
        if set(capability_by_name) != {function.__name__ for function in functions}:
            raise ProviderValidationError(
                "Custom builder capabilities do not match its registry declaration"
            )
        return functions


CC_PBX_BODY_TOKEN_KEYS = frozenset({"pbx_token_id", "ccpl_token_id", "ccpl_unique_token"})
# REST JSON credentials (partner APIs). Full JSON is never dumped
# into guest-visible settings — only these known keys are copied.
TENANT_PYTHON_CREDENTIAL_SETTING_KEYS = frozenset(
    {
        *CC_PBX_BODY_TOKEN_KEYS,
        "api_key",
        "api_secret",
        "access_token",
        "token",
        "credential_value",
        "base_url",
        "api_version",
    }
)


def _nonempty_vault_value(value: Any) -> bool:
    if value is None:
        return False
    return bool(str(value).strip())


_ROUTING_NAMES = frozenset(
    {"url", "base", "base_url", "api_base", "host", "endpoint", "server", "server_url", "domain"}
)


def is_routing_key(key: str) -> bool:
    """A setting that says where the tool connects (it carries the org's credential)."""
    name = key.strip().lower()
    return name in _ROUTING_NAMES or name.endswith(
        ("_url", "_uri", "_host", "_endpoint", "_domain")
    )


def merge_user_vault_into_settings(
    settings: Mapping[str, Any],
    user_vault: Mapping[str, str] | None,
    *,
    shared_credential: bool = False,
) -> dict[str, Any]:
    """Overlay per-user vault keys onto sandbox settings (the person's token wins).

    A person may bring their own token or setting, but may not change where the
    tool connects when the organization set that address or a shared credential
    rides along (the host-side proxy attaches it to the tool's calls), or a
    personal ``base_url`` could send the organization's secrets anywhere.
    Empty or whitespace-only vault values are ignored so a blank key does not
    wipe a tenant tool credential used as a single-admin fallback.
    """
    merged = dict(settings)
    if not user_vault:
        return merged
    for key, value in user_vault.items():
        if not _nonempty_vault_value(value):
            continue
        if is_routing_key(str(key)) and (shared_credential or str(key) in settings):
            continue
        merged[str(key)] = value
    return merged


def resolve_tenant_python_runtime_settings(
    settings: Mapping[str, Any],
    credential_value: str | None,
    user_vault: Mapping[str, str] | None,
) -> tuple[dict[str, Any], bool]:
    """Tool settings → tenant credential JSON → user vault (user wins).

    Same Team + same Python tool: each chatting user gets their own vault
    keys. Tenant credential is a shared fallback when the user has no value
    for that key.
    """
    merged, use_bearer = merge_tenant_python_settings(settings, credential_value)
    return (
        merge_user_vault_into_settings(
            merged, user_vault, shared_credential=bool(credential_value)
        ),
        use_bearer,
    )


def merge_tenant_python_settings(
    settings: Mapping[str, Any],
    credential_value: str | None,
) -> tuple[dict[str, Any], bool]:
    """Merge a narrow set of credential fields into sandbox settings.

    Returns ``(merged_settings, use_bearer_auth)``.

    Full credential JSON is never dumped into guest-visible settings (it can be
    echoed back via RunResult). Only known toolkit keys are copied; opaque
    string credentials stay out of settings and are injected as Bearer auth on
    the host-side HttpProxy instead.
    """
    merged = dict(settings)
    use_bearer = True
    if not credential_value:
        return merged, use_bearer
    try:
        parsed = json.loads(credential_value)
    except json.JSONDecodeError:
        # Opaque bearer / API key string — never place it in guest settings.
        return merged, use_bearer
    if not isinstance(parsed, dict):
        return merged, use_bearer
    for key in TENANT_PYTHON_CREDENTIAL_SETTING_KEYS:
        if key in parsed and parsed[key] is not None:
            merged[key] = parsed[key]
            use_bearer = False
    return merged, use_bearer


class TenantPythonProvider(BaseProvider):
    key = "tenant_python"
    label = "Editable Python"

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        del client, headers
        parsed = TenantPythonConfig.model_validate(config)
        return [
            Capability(
                name=item.name,
                description=item.description,
                approval_required=item.mutating,
                input_schema=item.input_schema,
            )
            for item in parsed.capabilities
        ]

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        capabilities = await self.enumerate_tools(config, client, headers)
        base_url = str((config.get("settings") or {}).get("base_url") or "")
        if base_url:
            await client.validate_url(base_url)
        return ConnectionResult(
            ok=True,
            message="Editable Python source passed AST checks; outbound hosts validated",
            capabilities=capabilities,
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        from app.core.settings import get_settings
        from app.tools.sandbox.orchestrator import SandboxOrchestrator

        parsed = TenantPythonConfig.model_validate(config)
        if parsed.version_status != "published":
            raise ProviderValidationError(
                "Editable Python tool must be published before agents can use it"
            )
        settings = get_settings()
        base_url = str(parsed.settings.get("base_url") or "")
        if base_url:
            await context.client.validate_url(base_url)

        orchestrator = SandboxOrchestrator(
            manager_url=settings.sandbox_manager_url,
            client=context.client,
            callback_base_url=settings.sandbox_callback_base_url,
            concurrency_limit=settings.sandbox_tenant_concurrency,
            image=settings.sandbox_python_image,
            tenant_key=str(context.tenant_id or "default"),
        )
        from app.organizations.features import tenant_feature_on
        from app.storages.tools import TOOL_ACCESS_KEY, tool_access

        # self.storage: the tool's own storage access, decided here and never by the guest
        # (none at all when the organization has Storages switched off).
        storage = (
            tool_access(
                parsed.settings,
                tenant_id=context.tenant_id,
                actor=f"tool:{context.tool_id or context.prefix}/{context.user_id or ''}",
            )
            if await tenant_feature_on(context.tenant_id, "storages")
            else None
        )
        from app.variables import values_named_in

        # self.pv: the org's values this tool's code names, under the tool's own settings
        # (a blank tool setting leaves the org's value in place).
        org_values = values_named_in(parsed.source_code, context.org_values)
        guest_settings: dict[str, Any] = dict(org_values)
        guest_settings.update(
            (key, value)
            for key, value in parsed.settings.items()
            if key != TOOL_ACCESS_KEY
            and (key not in org_values or _nonempty_vault_value(value))
        )
        # The person's vault entries this code names, or that replace a setting
        # it already gets (their own token for the shared one) — not all of them.
        known, _ = merge_tenant_python_settings(guest_settings, context.credential_value)
        named_vault = values_named_in(parsed.source_code, context.user_vault)
        personal = {
            key: value
            for key, value in (context.user_vault or {}).items()
            if key in named_vault or key in known
        }
        base_settings, use_bearer = merge_tenant_python_settings(
            guest_settings, context.credential_value
        )
        # No personal addresses when org secrets or a shared credential ride along.
        merged_settings = merge_user_vault_into_settings(
            base_settings,
            personal,
            shared_credential=bool(context.credential_value or org_values),
        )
        proxy_headers = dict(context.headers)
        if (
            use_bearer
            and context.credential_value
            and "Authorization" not in proxy_headers
        ):
            proxy_headers["Authorization"] = f"Bearer {context.credential_value}"

        return [
            self._make_capability_tool(
                orchestrator=orchestrator,
                parsed=parsed,
                capability=capability,
                headers=proxy_headers,
                force_approval=context.approval_required,
                wall_seconds=settings.sandbox_wall_seconds,
                runtime_settings=merged_settings,
                storage=storage.to_dict() if storage is not None else None,
            )
            for capability in parsed.capabilities
        ]

    def _make_capability_tool(
        self,
        *,
        orchestrator: Any,
        parsed: TenantPythonConfig,
        capability: TenantPythonCapability,
        headers: dict[str, str],
        force_approval: bool,
        wall_seconds: int,
        runtime_settings: dict[str, Any] | None = None,
        storage: dict[str, Any] | None = None,
    ) -> Any:
        from app.tools.sandbox.orchestrator import SandboxRunRequest, SandboxToolError

        sandbox_settings = runtime_settings if runtime_settings is not None else dict(
            parsed.settings
        )

        async def _runner(**kwargs: Any) -> Any:
            result = await orchestrator.run(
                SandboxRunRequest(
                    source_code=parsed.source_code,
                    settings=sandbox_settings,
                    capability=capability.name,
                    arguments=dict(kwargs),
                    headers=headers,
                    timeout_seconds=wall_seconds,
                    mutating=bool(force_approval or capability.mutating),
                    storage=storage,
                )
            )
            if not result.ok:
                raise SandboxToolError(result.error or "Sandbox run failed", result.trace)
            return result.value

        # Bare capability name (get_ticket) so model calls match agent/skill docs.
        _runner.__name__ = _safe_callable_name(capability.name)
        _runner.__doc__ = capability.description or capability.name
        _apply_json_schema_signature(_runner, capability.input_schema)
        if force_approval or capability.mutating:
            return approval(_runner)
        return _runner


def _apply_json_schema_signature(
    function: Any, input_schema: Mapping[str, Any] | None
) -> None:
    """Expose JSON-schema properties as real kwargs so Agno validates correctly.

    Without this, ``async def _runner(**kwargs)`` becomes a schema with an empty
    ``kwargs`` object (additionalProperties=false), and every tool call fails.

    Also sets ``__annotations__`` to match the signature. Agno wraps callables with
    Pydantic ``validate_call``, which reads annotations (not Parameter.annotation).
    Missing annotations raise KeyError and Agno silently drops the tool — the model
    then invents calls like ``get_ticket`` that are "not in request.tools".
    """
    schema = dict(input_schema or {})
    properties = (
        schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
    )
    required = {
        str(name)
        for name in (schema.get("required") or [])
        if isinstance(name, str) and name.isidentifier()
    }
    type_by_json: dict[str, Any] = {
        "string": str,
        "number": float,
        "integer": int,
        "boolean": bool,
        "object": dict[str, Any],
        "array": list[Any],
    }
    parameters: list[inspect.Parameter] = []
    annotations: dict[str, Any] = {"return": Any}
    for parameter_name, prop in properties.items():
        name = str(parameter_name)
        if not name.isidentifier():
            continue
        prop_schema = prop if isinstance(prop, dict) else {}
        annotation = type_by_json.get(str(prop_schema.get("type") or "string"), Any)
        default = (
            inspect.Parameter.empty
            if name in required
            else prop_schema.get("default", None)
        )
        parameters.append(
            inspect.Parameter(
                name,
                inspect.Parameter.KEYWORD_ONLY,
                default=default,
                annotation=annotation,
            )
        )
        annotations[name] = annotation
    function.__signature__ = inspect.Signature(  # type: ignore[attr-defined]
        parameters=parameters,
        return_annotation=Any,
    )
    function.__annotations__ = annotations


def _alias_mcp_error() -> None:
    """Bridge Agno 2.9 import names onto mcp>=1.28 (renames, not a missing install)."""
    try:
        import mcp.client.streamable_http as streamable_http
        import mcp.shared.exceptions as mcp_exceptions
    except ImportError:
        return
    if not hasattr(mcp_exceptions, "McpError") and hasattr(mcp_exceptions, "MCPError"):
        mcp_exceptions.McpError = mcp_exceptions.MCPError  # type: ignore[attr-defined]
    if not hasattr(streamable_http, "streamablehttp_client") and hasattr(
        streamable_http, "streamable_http_client"
    ):
        streamable_http.streamablehttp_client = streamable_http.streamable_http_client


_alias_mcp_error()


def no_redirect_mcp_client(
    headers: dict[str, str] | None = None,
    timeout: Any = None,
    auth: Any = None,
) -> Any:
    """The MCP SDK's HTTP client, minus redirects: the server's address was checked when
    the tool was saved, and a redirect would send the call (and its headers) elsewhere,
    an internal address included."""
    import httpx

    return httpx.AsyncClient(
        headers=headers,
        timeout=timeout or httpx.Timeout(30.0, read=300.0),
        auth=auth,
        follow_redirects=False,
    )


def _without_redirects(params_class: Any) -> Any:
    """Agno's MCP parameters with the SDK's ``httpx_client_factory`` set to ours."""
    from dataclasses import field, make_dataclass

    return make_dataclass(
        f"NoRedirect{params_class.__name__}",
        [("httpx_client_factory", Any, field(default=no_redirect_mcp_client))],
        bases=(params_class,),
    )


class MCPProvider(BaseProvider):
    key = "mcp"
    label = "MCP Server"

    def _toolkit(self, parsed: MCPConfig, headers: dict[str, str], prefix: str) -> Any:
        _alias_mcp_error()
        try:
            from agno.tools.mcp import MCPTools, SSEClientParams, StreamableHTTPClientParams
        except ImportError as exc:
            raise ProviderValidationError(
                "MCP client library is unavailable or incompatible on this Atlas backend "
                f"({exc}). Pin mcp>=1.28.1,<2 and rebuild the backend image."
            ) from exc

        params: Any
        if parsed.transport == "sse":
            params = _without_redirects(SSEClientParams)(
                url=parsed.url,
                headers=headers,
                timeout=float(parsed.timeout_seconds),
                sse_read_timeout=float(parsed.timeout_seconds),
            )
        else:
            from datetime import timedelta

            timeout = timedelta(seconds=parsed.timeout_seconds)
            params = _without_redirects(StreamableHTTPClientParams)(
                url=parsed.url,
                headers=headers,
                timeout=timeout,
                sse_read_timeout=timeout,
                terminate_on_close=True,
            )
        # An MCP server can do anything: tools that don't read as lookups wait
        # for approval.
        approvals = [
            name
            for name in parsed.include_tools
            if needs_approval(
                name, side_effects=True, destructive_tools=parsed.destructive_tools
            )
        ]
        return MCPTools(
            transport=parsed.transport,
            server_params=params,
            timeout_seconds=parsed.timeout_seconds,
            include_tools=parsed.include_tools,
            exclude_tools=parsed.exclude_tools,
            requires_confirmation_tools=approvals,
            # No prefix keeps MCP tool names as published by the server (Agno turns
            # an empty prefix into a leading "_"). Discovery still uses a temporary
            # "preview" prefix (stripped later).
            tool_name_prefix=prefix or None,
            refresh_connection=True,
        )

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        parsed = MCPConfig.model_validate(config)
        await client.validate_url(parsed.url)
        # Inspect never imports Agno/mcp. Streamable HTTP and SSE both use httpx
        # so Enumerate/Test work as soon as this module reloads.
        from app.tools.mcp_discover import (
            discover_sse_tools,
            discover_streamable_http_tools,
            humanize_outbound_error,
        )

        discover = (
            discover_sse_tools
            if parsed.transport == "sse"
            else discover_streamable_http_tools
        )
        try:
            return await discover(
                parsed.url,
                headers=headers,
                timeout_seconds=float(parsed.timeout_seconds),
                validate_url=client.validate_url,
            )
        except ProviderValidationError:
            raise
        except Exception as exc:
            raise ProviderValidationError(
                humanize_outbound_error(
                    exc, url=parsed.url, has_credential=bool(headers)
                )
            ) from exc

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        capabilities = await self.enumerate_tools(config, client, headers)
        return ConnectionResult(
            ok=True,
            message=f"Connected and discovered {len(capabilities)} MCP tools",
            capabilities=capabilities,
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        parsed = MCPConfig.model_validate(config)
        if not parsed.include_tools:
            raise ProviderValidationError("Select at least one reviewed MCP tool")
        await context.client.validate_url(parsed.url)
        toolkit = self._toolkit(parsed, context.headers, "")
        if context.approval_required:
            toolkit.requires_confirmation_tools = list(parsed.include_tools)
        return [toolkit]


class IntegrationProvider(BaseProvider):
    key = "integration"
    label = "Connected app"

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        from app.integrations.catalog import get_spec

        spec = get_spec(IntegrationConfig.model_validate(config).integration)
        assert spec is not None
        return [
            Capability(
                name=tool.name, description=tool.description, approval_required=tool.approval
            )
            for tool in spec.tools
        ]

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        return ConnectionResult(
            ok=True,
            message="Runs with each person's own connection (Settings → Integrations)",
            capabilities=await self.enumerate_tools(config, client, headers),
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        from app.integrations import tools as integration_tools
        from app.integrations.catalog import get_spec

        spec = get_spec(IntegrationConfig.model_validate(config).integration)
        if spec is None or context.integration_access is None:
            raise ProviderValidationError("Integration tools need a signed-in person")
        return integration_tools.build(spec, context.integration_access)


class AgentMailProvider(BaseProvider):
    key = "agentmail"
    label = "Email inbox (AgentMail)"

    async def enumerate_tools(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> list[Capability]:
        from app.agentmail import CAPABILITIES

        AgentMailConfig.model_validate(config)
        return [
            Capability(name=name, description=description, approval_required=needs_approval)
            for name, description, needs_approval in CAPABILITIES
        ]

    async def test_connection(
        self, config: Mapping[str, Any], client: SafeRestClient, headers: dict[str, str]
    ) -> ConnectionResult:
        return ConnectionResult(
            ok=True,
            message="Set up by the platform on the AgentMail page",
            capabilities=await self.enumerate_tools(config, client, headers),
        )

    async def build_tools(
        self, config: Mapping[str, Any], context: ProviderBuildContext
    ) -> list[Any]:
        from app.agentmail import build_tools as agentmail_tools

        AgentMailConfig.model_validate(config)
        if context.agentmail is None:
            return []
        return agentmail_tools(context.agentmail, context.prefix)


PROVIDERS: dict[str, ToolProvider] = {
    provider.key: provider
    for provider in (
        HttpProvider(),
        OpenAPIProvider(),
        PythonToolkitProvider(),
        CustomPythonProvider(),
        TenantPythonProvider(),
        MCPProvider(),
        IntegrationProvider(),
        AgentMailProvider(),
    )
}


def provider_catalog() -> list[dict[str, Any]]:
    return [
        {
            "key": provider.key,
            "label": provider.label,
            "enabled": True,
            "remote": provider.key in {"http", "openapi", "mcp", "tenant_python"},
        }
        for provider in PROVIDERS.values()
        # Connected apps' and inboxes' tools are managed elsewhere, not in the tool builder.
        if provider.key not in {"integration", "agentmail"}
    ]


def toolkit_catalog() -> list[dict[str, Any]]:
    return public_toolkit_catalog()


def custom_tool_catalog() -> list[dict[str, object]]:
    return public_custom_tool_catalog()


def _instantiate_toolkit(
    spec: ToolkitSpec, options: Mapping[str, Any], credential_value: str | None
) -> Any:
    from app.tools.web_safe import SAFE_WEB_TOOLKITS

    # Agno's web-reading toolkits fetch any address; these keys get Atlas's
    # versions, which reach the public internet only.
    toolkit_type = SAFE_WEB_TOOLKITS.get(spec.key)
    if toolkit_type is None:
        module = import_module(f"agno.tools.{spec.module}")
        toolkit_type = getattr(module, spec.class_name)
    kwargs = {str(spec.options[name].get("kwarg", name)): value for name, value in options.items()}
    if credential_value is not None:
        kwargs[spec.credentials[0].kwarg] = credential_value
    try:
        return toolkit_type(**kwargs)
    except (ImportError, ModuleNotFoundError) as exc:
        raise ProviderValidationError(spec.install_hint or str(exc)) from exc
    except TypeError as exc:
        raise ProviderValidationError(
            f"{spec.label} is incompatible with the installed Agno version"
        ) from exc


def _toolkit_capabilities(toolkit: Any, spec: ToolkitSpec) -> list[Capability]:
    return [
        Capability(
            name=name,
            description=getattr(function, "description", "") or spec.description,
            approval_required=needs_approval(
                name, side_effects=spec.side_effects, destructive_tools=[]
            ),
            input_schema=getattr(function, "parameters", None) or {},
        )
        for name, function in list(toolkit.functions.items())[:MAX_TOOLS]
    ]


def legacy_http_config(values: Mapping[str, Any]) -> dict[str, Any]:
    config = dict(values.get("config") or {})
    return {
        "base_url": values.get("base_url", ""),
        "method": values.get("http_method", "GET"),
        "path": values.get("path", ""),
        "request_schema": values.get("request_schema") or {"type": "object", "properties": {}},
        "response_description": values.get("response_description"),
        "response_schema": values.get("response_schema"),
        "headers": values.get("headers") or {},
        "credential_header": config.get("credential_header", "Authorization"),
        "credential_prefix": config.get("credential_prefix", "Bearer "),
        "timeout_seconds": config.get("timeout_seconds", 10),
    }


def _validate_remote_url(value: str) -> None:
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Only HTTPS URLs without embedded credentials are supported")


def _validate_headers(headers: Mapping[str, str]) -> None:
    blocked = {"authorization", "cookie", "proxy-authorization", "x-api-key", "api-key"}
    routing = {"host", "content-length", "connection"}
    if any(name.lower() in blocked for name in headers):
        raise ValueError("Secret-bearing headers must use a TenantCredential")
    if any(name.lower() in routing for name in headers):
        raise ValueError("Routing and hop-by-hop headers are forbidden")
    if any(len(name) > 100 or len(value) > 2000 for name, value in headers.items()):
        raise ValueError("Header name or value is too long")


def _validate_credential_header(name: str) -> None:
    if name.lower() in {"host", "content-length", "connection", "cookie"} or len(name) > 100:
        raise ValueError("Unsafe credential header")


def _validate_object_schema(schema: Mapping[str, Any]) -> None:
    if schema.get("type") != "object" or not isinstance(schema.get("properties", {}), dict):
        raise ValueError("Schema root must be an object")
    if len(schema.get("properties", {})) > 100:
        raise ValueError("Schema contains too many properties")


def _openapi_request_schema(
    path_item: Mapping[str, Any], operation: Mapping[str, Any]
) -> dict[str, Any]:
    properties: dict[str, Any] = {}
    required: list[str] = []
    parameters = list(path_item.get("parameters") or []) + list(operation.get("parameters") or [])
    for parameter in parameters[:100]:
        if not isinstance(parameter, dict) or "$ref" in parameter:
            continue
        name = parameter.get("name")
        schema = parameter.get("schema")
        if isinstance(name, str) and name.isidentifier() and isinstance(schema, dict):
            properties[name] = {
                key: value
                for key, value in schema.items()
                if key in {"type", "description", "default", "enum"}
            }
            if parameter.get("required"):
                required.append(name)
    body = operation.get("requestBody")
    if isinstance(body, dict):
        content = body.get("content", {})
        media = content.get("application/json", {}) if isinstance(content, dict) else {}
        schema = media.get("schema") if isinstance(media, dict) else None
        if isinstance(schema, dict) and schema.get("type") == "object":
            for name, item in list(schema.get("properties", {}).items())[:100]:
                if isinstance(name, str) and name.isidentifier() and isinstance(item, dict):
                    properties[name] = item
            required.extend(name for name in schema.get("required", []) if name in properties)
    result = {"type": "object", "properties": properties}
    if required:
        result["required"] = sorted(set(required))
    return result


def _safe_callable_name(name: str) -> str:
    value = re.sub(r"[^A-Za-z0-9_]", "_", name)
    return value if value and not value[0].isdigit() else f"tool_{value}"


def _mark_toolkit_approvals(
    toolkit: Any,
    require_all: bool,
    destructive_tools: list[str],
    *,
    side_effects: bool = False,
) -> None:
    """Flag destructive/mutating toolkit functions without renaming them.

    Tool names stay as capability names (``add``, ``get_ticket``, …) so model
    tool calls match agent instructions and ``request.tools``.
    """
    # Async runs use async_functions (async variants win over sync ones), so
    # both are marked.
    for functions in (toolkit.functions, getattr(toolkit, "async_functions", {})):
        for name, function in functions.items():
            if require_all or needs_approval(
                name, side_effects=side_effects, destructive_tools=destructive_tools
            ):
                function.requires_confirmation = True


def validate_arguments(schema: dict[str, Any], arguments: dict[str, Any]) -> None:
    try:
        validate_json(arguments, schema)
    except JsonSchemaValidationError as exc:
        raise ProviderValidationError(
            f"Arguments do not match operation schema: {exc.message}"
        ) from exc
