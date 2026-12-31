import logging
import time
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.copy_helpers import copy_name, unique_copy_slug
from app.api.schemas import (
    PlatformPythonPackageOut,
    ToolDefinitionBase,
    ToolDefinitionCreateIn,
    ToolDefinitionOut,
    ToolDefinitionUpdateIn,
    ToolDefinitionVersionOut,
    ToolProviderCatalogOut,
    ToolRestoreIn,
    ToolValidationOut,
)
from app.auth.dependencies import require_roles
from app.core.settings import Settings, get_settings
from app.db.models import BUILD_ROLES, ToolDefinition
from app.db.repositories import (
    CredentialRepository,
    PlatformPythonPackageRepository,
    ToolDefinitionRepository,
    ToolDefinitionVersionRepository,
)
from app.db.session import tenant_session
from app.tenancy.context import TenantContext
from app.tools.custom import CUSTOM_TOOL_BY_KEY
from app.tools.direct_call import (
    DirectCallError,
    check_arguments,
    describe_tool_functions,
    invoke_tool_function,
    prepare_tool_function,
)
from app.tools.providers import (
    PROVIDERS,
    custom_tool_catalog,
    provider_catalog,
    toolkit_catalog,
    toolkit_option_urls,
)
from app.tools.registry import SafeRestClient, UnsafeOutboundRequest
from app.tools.sandbox.templates import (
    CC_PBX_DEFAULT_CAPABILITIES,
    CC_PBX_DEFAULT_SETTINGS,
    CC_PBX_STARTER_SOURCE,
)
from app.tools.sandbox.validator import SandboxValidationError, validate_dependencies
from app.tools.toolkit_catalog import TOOLKIT_BY_KEY, toolkit_availability

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/tools", tags=["admin-tools"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(*BUILD_ROLES))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]


def _out(row: ToolDefinition) -> ToolDefinitionOut:
    return ToolDefinitionOut(
        id=row.id,
        name=row.name,
        slug=row.slug,
        description=row.description,
        category=row.category,
        kind=row.kind,
        http_method=row.http_method,
        base_url=row.base_url,
        path=row.path,
        request_schema=row.request_schema,
        response_description=row.response_description,
        response_schema=row.response_schema,
        headers=row.headers,
        config=PROVIDERS.get(row.kind, PROVIDERS["http"]).redact_config(row.config),
        credential_id=row.credential_id,
        approval_required=row.approval_required,
        active=row.active,
        connection_status=row.connection_status,
        last_validated_at=row.last_validated_at,
        last_validation_error=row.last_validation_error,
        published_version_id=row.published_version_id,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _version_out(row: Any) -> ToolDefinitionVersionOut:
    return ToolDefinitionVersionOut.model_validate(row, from_attributes=True)


async def _validate_targets(kind: str, config: dict[str, Any], settings: Settings) -> None:
    urls: list[str] = []
    if kind == "http":
        urls.append(str(config["base_url"]))
    elif kind == "openapi":
        urls.extend(
            str(value)
            for value in (config.get("source_url"), config.get("base_url_override"))
            if value
        )
    elif kind == "mcp":
        urls.append(str(config["url"]))
    elif kind == "custom_python":
        spec = CUSTOM_TOOL_BY_KEY[str(config["custom_tool"])]
        parsed = spec.settings_model.model_validate(config.get("settings", {}))
        urls.extend(str(getattr(parsed, field_name)) for field_name in spec.url_fields)
    elif kind == "python_toolkit":
        urls.extend(toolkit_option_urls(config.get("options") or {}))
    elif kind == "tenant_python":
        base = (config.get("settings") or {}).get("base_url")
        if base:
            urls.append(str(base))
    try:
        client = SafeRestClient(settings.allowed_outbound_hosts)
        for url in urls:
            await client.validate_url(url)
    except UnsafeOutboundRequest as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


async def _validate_storage_access(
    kind: str, config: dict[str, Any], session: AsyncSession, context: TenantContext
) -> None:
    """A Python tool's Storage access must be valid and name only this workspace's storages."""
    from pydantic import ValidationError

    from app.storages.service import check_ids
    from app.storages.tools import TOOL_ACCESS_KEY, ToolStorageSettings

    raw = (config.get("settings") or {}).get(TOOL_ACCESS_KEY)
    if kind != "tenant_python" or raw is None:
        return
    try:
        parsed = ToolStorageSettings.model_validate(raw)
        await check_ids(session, context, parsed.storage_ids)
    except (ValidationError, ValueError) as exc:
        raise HTTPException(status_code=422, detail="Storage access is not valid") from exc
    except LookupError as exc:
        raise HTTPException(status_code=422, detail="Storage not found") from exc


async def _validate_tenant_python_deps(
    kind: str, config: dict[str, Any], session: AsyncSession
) -> None:
    if kind != "tenant_python":
        return
    allowlist = await PlatformPythonPackageRepository(session).allowlist_pairs()
    try:
        validate_dependencies(list(config.get("dependencies") or []), allowlist)
    except SandboxValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


# The HTTP fields a tool row keeps beside its config (the older flat shape).
_HTTP_TOP_LEVEL_FIELDS = frozenset(
    {
        "http_method",
        "base_url",
        "path",
        "request_schema",
        "response_description",
        "response_schema",
        "headers",
    }
)


def _row_values(row: ToolDefinition) -> dict[str, Any]:
    return {
        "name": row.name,
        "slug": row.slug,
        "description": row.description,
        "category": row.category,
        "kind": row.kind,
        "http_method": row.http_method,
        "base_url": row.base_url,
        "path": row.path,
        "request_schema": row.request_schema,
        "response_description": row.response_description,
        "response_schema": row.response_schema,
        "headers": row.headers,
        "config": row.config,
        "credential_id": row.credential_id,
        "approval_required": row.approval_required,
        "active": row.active,
    }


async def _credential_headers(
    row: ToolDefinition,
    context: TenantContext,
    session: AsyncSession,
) -> dict[str, str]:
    if row.credential_id is None:
        return {}
    credential = await CredentialRepository(session, context).get(row.credential_id)
    if credential is None:
        raise HTTPException(status_code=422, detail="Credential not found for tenant")
    from app.agent_runtime.factory import AgentFactoryService

    header = str(row.config.get("credential_header", "Authorization"))
    prefix = str(row.config.get("credential_prefix", "Bearer "))
    return {
        header: prefix
        + AgentFactoryService._decrypt(credential.encrypted_value, credential.key_version)
    }


async def _validate_python_toolkit_credential(
    kind: str,
    config: dict[str, Any],
    credential_id: uuid.UUID | None,
    context: TenantContext,
    session: AsyncSession,
) -> None:
    if kind != "python_toolkit":
        return
    spec = TOOLKIT_BY_KEY[str(config["toolkit"])]
    available, reason = toolkit_availability(spec)
    if not available:
        raise HTTPException(status_code=422, detail=reason or "Toolkit is unavailable")
    if not spec.credentials:
        return
    if credential_id is None:
        raise HTTPException(
            status_code=422,
            detail=f"{spec.label} requires a '{spec.credentials[0].provider}' credential",
        )
    credential = await CredentialRepository(session, context).get(credential_id)
    if credential is None:
        raise HTTPException(status_code=422, detail="Credential not found for tenant")
    if credential.provider != spec.credentials[0].provider:
        raise HTTPException(
            status_code=422,
            detail=(f"{spec.label} requires credential provider '{spec.credentials[0].provider}'"),
        )


async def _validate_custom_python_credential(
    kind: str,
    config: dict[str, Any],
    credential_id: uuid.UUID | None,
    context: TenantContext,
    session: AsyncSession,
) -> None:
    if kind != "custom_python":
        return
    spec = CUSTOM_TOOL_BY_KEY[str(config["custom_tool"])]
    if spec.credential_provider is None:
        return
    if credential_id is None:
        raise HTTPException(
            status_code=422,
            detail=f"{spec.label} requires a '{spec.credential_provider}' credential",
        )
    credential = await CredentialRepository(session, context).get(credential_id)
    if credential is None:
        raise HTTPException(status_code=422, detail="Credential not found for tenant")
    if credential.provider != spec.credential_provider:
        raise HTTPException(
            status_code=422,
            detail=(
                f"{spec.label} requires credential provider "
                f"'{spec.credential_provider}'"
            ),
        )


def _tenant_python_capability_dicts(config: dict[str, Any]) -> list[dict[str, Any]]:
    """Resolve capability dicts, AST-discovering when the list is empty."""
    from app.tools.providers import TenantPythonConfig

    parsed = TenantPythonConfig.model_validate(config)
    return [item.model_dump(mode="json") for item in parsed.capabilities]


async def _sync_tenant_python_draft(
    row: ToolDefinition,
    context: TenantContext,
    session: AsyncSession,
) -> None:
    if row.kind != "tenant_python":
        return
    config = dict(row.config or {})
    try:
        capabilities = _tenant_python_capability_dicts(config)
        # Persist discovered names so agent UI can show real capability counts.
        if capabilities != list(config.get("capabilities") or []):
            config["capabilities"] = capabilities
            row.config = config
    except ValueError:
        capabilities = list(config.get("capabilities") or [])
    await ToolDefinitionVersionRepository(session, context).upsert_draft(
        tool_definition_id=row.id,
        source_code=str(config.get("source_code") or ""),
        dependencies=list(config.get("dependencies") or []),
        capabilities=capabilities,
        settings=dict(config.get("settings") or {}),
        created_by=context.user_id,
    )


async def _serialize_tool(session: AsyncSession, row: ToolDefinition) -> ToolDefinitionOut:
    """Refresh before sync serialization to avoid expired timestamp lazy-loads."""
    await session.refresh(row)
    return _out(row)


async def _inspect_definition(
    row: ToolDefinition,
    context: TenantContext,
    session: AsyncSession,
    settings: Settings,
    *,
    test: bool,
) -> ToolValidationOut:
    provider = PROVIDERS[row.kind]
    client = SafeRestClient(
        settings.allowed_outbound_hosts,
        timeout_seconds=float(row.config.get("timeout_seconds", 10)),
    )
    headers = await _credential_headers(row, context, session)
    try:
        if test:
            result = await provider.test_connection(row.config, client, headers)
        else:
            capabilities = await provider.enumerate_tools(row.config, client, headers)
            from app.tools.providers import ConnectionResult

            result = ConnectionResult(
                ok=True, message="Capabilities enumerated", capabilities=capabilities
            )
    except HTTPException:
        raise
    except Exception as exc:
        from app.tools.mcp_discover import humanize_outbound_error

        target = str((row.config or {}).get("url") or (row.config or {}).get("base_url") or "")
        detail = humanize_outbound_error(
            exc, url=target or None, has_credential=bool(headers)
        )
        if test:
            row.connection_status = "failed"
            row.last_validated_at = datetime.now(UTC)
            row.last_validation_error = detail[:500]
            await ToolDefinitionRepository(session, context).audit(
                action="tool.test",
                resource_type="tool_definition",
                resource_id=str(row.id),
                details={"ok": False, "provider": row.kind, "error": detail[:200]},
            )
            await session.flush()
        raise HTTPException(status_code=422, detail=detail) from exc
    if test:
        row.connection_status = "connected"
        row.last_validated_at = datetime.now(UTC)
        row.last_validation_error = None
        await ToolDefinitionRepository(session, context).audit(
            action="tool.test",
            resource_type="tool_definition",
            resource_id=str(row.id),
            details={
                "ok": True,
                "provider": row.kind,
                "capability_count": len(result.capabilities),
            },
        )
        await session.flush()
    return ToolValidationOut.model_validate(result.model_dump())


@router.get("/providers", response_model=list[ToolProviderCatalogOut])
async def list_providers(context: AdminContext) -> list[ToolProviderCatalogOut]:
    return [ToolProviderCatalogOut.model_validate(item) for item in provider_catalog()]


@router.get("/categories", response_model=list[str])
async def list_tool_categories(context: AdminContext, session: TenantSession) -> list[str]:
    """Categories already used by this workspace's tools, for suggestions."""
    return await ToolDefinitionRepository(session, context).categories()


@router.get("/toolkits")
async def list_toolkits(context: AdminContext) -> list[dict[str, Any]]:
    return toolkit_catalog()


@router.get("/custom-python")
async def list_custom_python_tools(context: AdminContext) -> list[dict[str, object]]:
    return custom_tool_catalog()


@router.get("/sandbox-packages", response_model=list[PlatformPythonPackageOut])
async def list_active_sandbox_packages_for_editors(
    context: AdminContext, session: TenantSession
) -> list[PlatformPythonPackageOut]:
    """Active platform allowlist packages (read-only for tenant tool editors)."""
    del context
    rows = await PlatformPythonPackageRepository(session).list(active_only=True)
    return [
        PlatformPythonPackageOut.model_validate(row, from_attributes=True) for row in rows
    ]


@router.get("/tenant-python/templates")
async def list_tenant_python_templates(context: AdminContext) -> list[dict[str, Any]]:
    del context
    return [
        {
            "key": "cc_pbx",
            "label": "Contact Center PBX starter",
            "source_code": CC_PBX_STARTER_SOURCE,
            "capabilities": CC_PBX_DEFAULT_CAPABILITIES,
            "settings": CC_PBX_DEFAULT_SETTINGS,
            "dependencies": [],
        }
    ]


@router.post("/validate", response_model=ToolValidationOut)
async def validate_tool(
    body: ToolDefinitionCreateIn,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolValidationOut:
    await _validate_targets(body.kind, body.config, settings)
    await _validate_tenant_python_deps(body.kind, body.config, session)
    provider = PROVIDERS[body.kind]
    capabilities = []
    if body.kind in {"http", "python_toolkit", "custom_python", "tenant_python"}:
        capabilities = await provider.enumerate_tools(
            body.config, SafeRestClient(settings.allowed_outbound_hosts), {}
        )
    return ToolValidationOut(
        ok=True,
        message="Provider configuration is valid",
        capabilities=[item.model_dump() for item in capabilities],
    )


@router.get("", response_model=list[ToolDefinitionOut])
async def list_tools(context: AdminContext, session: TenantSession) -> list[ToolDefinitionOut]:
    return [_out(row) for row in await ToolDefinitionRepository(session, context).list()]


@router.post("", response_model=ToolDefinitionOut, status_code=201)
async def create_tool(
    body: ToolDefinitionCreateIn,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolDefinitionOut:
    await _validate_targets(body.kind, body.config, settings)
    await _validate_tenant_python_deps(body.kind, body.config, session)
    await _validate_storage_access(body.kind, body.config, session, context)
    await _validate_python_toolkit_credential(
        body.kind, body.config, body.credential_id, context, session
    )
    await _validate_custom_python_credential(
        body.kind, body.config, body.credential_id, context, session
    )
    tools = ToolDefinitionRepository(session, context)
    if await tools.get_by_slug(body.slug) is not None:
        raise HTTPException(status_code=409, detail="A tool with that slug already exists")
    values = body.model_dump()
    if body.kind == "tenant_python":
        values["config"] = {**values["config"], "version_status": "draft"}
    try:
        row = await tools.create(values)
    except LookupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await _sync_tenant_python_draft(row, context, session)
    return await _serialize_tool(session, row)


@router.get("/{tool_id}", response_model=ToolDefinitionOut)
async def get_tool(
    tool_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> ToolDefinitionOut:
    row = await ToolDefinitionRepository(session, context).get(tool_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    return _out(row)


@router.get("/{tool_id}/functions")
async def list_tool_functions(
    tool_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    version: Annotated[Literal["draft", "published"], Query()] = "published",
) -> dict[str, Any]:
    """The functions a tool exposes, for a flow tool step or the test panel.

    ``version=draft`` describes an editable Python tool's latest saved draft.
    """
    row = await ToolDefinitionRepository(session, context).get(tool_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    try:
        functions = await describe_tool_functions(
            session, context, row, prefer_draft=version == "draft"
        )
    except DirectCallError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return {"id": str(row.id), "slug": row.slug, "name": row.name, "functions": functions}


def _not_managed(row: ToolDefinition) -> None:
    """A connected app's tool belongs to the Integrations page."""
    if row.kind == "integration":
        raise HTTPException(
            status_code=409,
            detail="This tool comes from Integrations: turn the app on or off there",
        )
    if row.kind == "agentmail":
        raise HTTPException(
            status_code=409,
            detail="This tool comes from the platform's AgentMail setup",
        )


@router.post("/{tool_id}/clone", response_model=ToolDefinitionOut, status_code=201)
async def clone_tool(
    tool_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolDefinitionOut:
    repo = ToolDefinitionRepository(session, context)
    source = await repo.get(tool_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    _not_managed(source)

    async def slug_taken(slug: str) -> bool:
        return await repo.get_by_slug(slug) is not None

    try:
        new_slug = await unique_copy_slug(source.slug, slug_taken)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    values = _row_values(source)
    values["name"] = copy_name(source.name)
    values["slug"] = new_slug
    if values["kind"] == "tenant_python":
        values["config"] = {**dict(values.get("config") or {}), "version_status": "draft"}
    await _validate_targets(values["kind"], values["config"], settings)
    await _validate_tenant_python_deps(values["kind"], values["config"], session)
    await _validate_python_toolkit_credential(
        values["kind"], values["config"], values.get("credential_id"), context, session
    )
    await _validate_custom_python_credential(
        values["kind"], values["config"], values.get("credential_id"), context, session
    )
    try:
        row = await repo.create(values)
    except LookupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await _sync_tenant_python_draft(row, context, session)
    return await _serialize_tool(session, row)


@router.patch("/{tool_id}", response_model=ToolDefinitionOut)
async def update_tool(
    tool_id: uuid.UUID,
    body: ToolDefinitionUpdateIn,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolDefinitionOut:
    repo = ToolDefinitionRepository(session, context)
    current = await repo.get(tool_id)
    if current is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    _not_managed(current)
    changes = body.model_dump(exclude_unset=True)
    stored = _row_values(current)
    new_http_config = "config" in changes and changes.get("kind", current.kind) in {
        "http",
        "rest",
        "webhook",
    }
    if new_http_config:
        # A new HTTP config decides; the stored top-level copies of its fields would
        # otherwise win over it (they are authoritative when sent), and are rewritten
        # from it below.
        for key in _HTTP_TOP_LEVEL_FIELDS - changes.keys():
            stored.pop(key, None)
    merged = ToolDefinitionBase.model_validate(stored | changes)
    await _validate_targets(merged.kind, merged.config, settings)
    await _validate_tenant_python_deps(merged.kind, merged.config, session)
    await _validate_storage_access(merged.kind, merged.config, session, context)
    await _validate_python_toolkit_credential(
        merged.kind, merged.config, merged.credential_id, context, session
    )
    await _validate_custom_python_credential(
        merged.kind, merged.config, merged.credential_id, context, session
    )
    written = changes.keys() | (_HTTP_TOP_LEVEL_FIELDS if new_http_config else set())
    validated_changes = {key: value for key, value in merged.model_dump().items() if key in written}
    if merged.kind == "http" and merged.http_method != "GET":
        validated_changes["approval_required"] = True
    if merged.kind == "tenant_python":
        config = dict(validated_changes.get("config") or merged.config)
        # Editing published source creates a new draft state on the definition.
        if config.get("version_status") == "published" and "config" in changes:
            config["version_status"] = "draft"
        validated_changes["config"] = config
    try:
        row = await repo.update(tool_id, validated_changes)
    except LookupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    assert row is not None
    await _sync_tenant_python_draft(row, context, session)
    return await _serialize_tool(session, row)


@router.post("/{tool_id}/validate-source", response_model=ToolValidationOut)
async def validate_tenant_python_source(
    tool_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolValidationOut:
    repo = ToolDefinitionRepository(session, context)
    row = await repo.get(tool_id)
    if row is None or row.kind != "tenant_python":
        raise HTTPException(status_code=404, detail="Editable Python tool not found")
    await _validate_targets(row.kind, row.config, settings)
    await _validate_tenant_python_deps(row.kind, row.config, session)
    result = await _inspect_definition(row, context, session, settings, test=False)
    discovered = [
        {
            "name": item.name,
            "description": item.description,
            "mutating": item.approval_required,
            "input_schema": item.input_schema,
        }
        for item in result.capabilities
    ]
    config = dict(row.config or {})
    config["capabilities"] = discovered
    versions = ToolDefinitionVersionRepository(session, context)
    draft = await versions.latest_draft(row.id)
    if draft is not None:
        config["version_status"] = "validated"
        row.config = config
        await versions.mark_validated(draft.id)
        draft.capabilities = discovered
        await session.flush()
    else:
        # Update discovered capabilities without claiming a validated version exists.
        row.config = config
        await session.flush()
    await repo.audit(
        action="tool.validate",
        resource_type="tool_definition",
        resource_id=str(row.id),
        details={"ok": True, "capabilities": len(result.capabilities)},
    )
    return result


@router.post("/{tool_id}/publish", response_model=ToolDefinitionOut)
async def publish_tenant_python(
    tool_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolDefinitionOut:
    repo = ToolDefinitionRepository(session, context)
    row = await repo.get(tool_id)
    if row is None or row.kind != "tenant_python":
        raise HTTPException(status_code=404, detail="Editable Python tool not found")
    await _validate_targets(row.kind, row.config, settings)
    await _validate_tenant_python_deps(row.kind, row.config, session)
    result = await _inspect_definition(row, context, session, settings, test=False)
    # Inspect returns approval_required; draft/version rows store mutating.
    discovered = [
        {
            "name": item.name,
            "description": item.description,
            "mutating": item.approval_required,
            "input_schema": item.input_schema,
        }
        for item in result.capabilities
    ]
    config = dict(row.config or {})
    config["capabilities"] = discovered
    row.config = config
    versions = ToolDefinitionVersionRepository(session, context)
    draft = await versions.latest_draft(row.id)
    if draft is None:
        draft = await versions.upsert_draft(
            tool_definition_id=row.id,
            source_code=str(config.get("source_code") or ""),
            dependencies=list(config.get("dependencies") or []),
            capabilities=discovered,
            settings=dict(config.get("settings") or {}),
            created_by=context.user_id,
        )
    else:
        draft.capabilities = discovered
        await session.flush()
    published = await versions.publish(draft.id, row)
    if published is None:
        raise HTTPException(status_code=422, detail="Unable to publish tool version")
    return await _serialize_tool(session, row)


@router.get("/{tool_id}/versions", response_model=list[ToolDefinitionVersionOut])
async def list_tool_versions(
    tool_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[ToolDefinitionVersionOut]:
    row = await ToolDefinitionRepository(session, context).get(tool_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    versions = await ToolDefinitionVersionRepository(session, context).list_for_tool(tool_id)
    return [_version_out(item) for item in versions]


@router.get("/{tool_id}/versions/{version_id}", response_model=ToolDefinitionVersionOut)
async def get_tool_version(
    tool_id: uuid.UUID,
    version_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
) -> ToolDefinitionVersionOut:
    row = await ToolDefinitionRepository(session, context).get(tool_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    version = await ToolDefinitionVersionRepository(session, context).get(version_id)
    if version is None or version.tool_definition_id != tool_id:
        raise HTTPException(status_code=404, detail="Tool version not found")
    return _version_out(version)


@router.post("/{tool_id}/versions/{version_id}/restore", response_model=ToolDefinitionOut)
async def restore_tool_version(
    tool_id: uuid.UUID,
    version_id: uuid.UUID,
    body: ToolRestoreIn,
    context: AdminContext,
    session: TenantSession,
) -> ToolDefinitionOut:
    repo = ToolDefinitionRepository(session, context)
    row = await repo.get(tool_id)
    if row is None or row.kind != "tenant_python":
        raise HTTPException(status_code=404, detail="Editable Python tool not found")
    versions = ToolDefinitionVersionRepository(session, context)
    try:
        await versions.restore_version(
            row,
            version_id,
            as_draft=body.as_draft,
            created_by=context.user_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _serialize_tool(session, row)


@router.post("/{tool_id}/test", response_model=ToolValidationOut)
async def test_tool(
    tool_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolValidationOut:
    row = await ToolDefinitionRepository(session, context).get(tool_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    return await _inspect_definition(row, context, session, settings, test=True)


class ToolRunIn(BaseModel):
    function: str = Field(min_length=1, max_length=120)
    arguments: dict[str, Any] = Field(default_factory=dict)
    # Editable Python tools: run the latest saved draft instead of the live version.
    version: Literal["draft", "published"] = "published"
    # A function that needs approval runs only when the admin confirmed it.
    confirm: bool = False


class ToolRunOut(BaseModel):
    function: str
    ok: bool
    result: Any = None
    error: str | None = None
    duration_ms: int


MAX_RUN_ERROR_CHARS = 2000


@router.post("/{tool_id}/run", response_model=ToolRunOut)
async def run_tool_function(
    tool_id: uuid.UUID,
    body: ToolRunIn,
    context: AdminContext,
    session: TenantSession,
) -> ToolRunOut:
    """Call one function of a tool with the given arguments (the Test Tool panel).

    The tool is built exactly as an agent run builds it, so the same outbound
    allowlist, credentials and sandbox apply. Every run is audited.
    """
    repo = ToolDefinitionRepository(session, context)
    row = await repo.get(tool_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    try:
        target = await prepare_tool_function(
            session,
            context,
            row,
            body.function,
            prefer_draft=body.version == "draft",
            approved=body.confirm,
        )
    except DirectCallError as exc:
        if exc.status_code == 403:
            raise HTTPException(
                status_code=403,
                detail="This function needs approval. Confirm the run to call it.",
            ) from exc
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    try:
        check_arguments(target, body.arguments)
    except DirectCallError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    started = time.monotonic()
    ok, result, error = True, None, None
    try:
        result = await invoke_tool_function(target, body.arguments)
    except DirectCallError as exc:  # timeouts, oversized results
        ok, error = False, str(exc)
    except Exception as exc:  # the tool's own failure is the test result
        message = str(exc) or type(exc).__name__
        trace = getattr(exc, "trace", None)  # builders testing their tool see where it broke
        if trace:
            message = f"{message}\n{trace}"
        ok, error = False, message[:MAX_RUN_ERROR_CHARS]
    duration_ms = int((time.monotonic() - started) * 1000)
    await repo.audit(
        action="tool.run",
        resource_type="tool_definition",
        resource_id=str(row.id),
        details={
            "function": body.function,
            "version": body.version,
            "ok": ok,
            "confirmed": bool(body.confirm and target.requires_approval),
        },
    )
    return ToolRunOut(
        function=body.function, ok=ok, result=result, error=error, duration_ms=duration_ms
    )


@router.get("/{tool_id}/capabilities", response_model=ToolValidationOut)
async def enumerate_tool_capabilities(
    tool_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> ToolValidationOut:
    row = await ToolDefinitionRepository(session, context).get(tool_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Tool not found")
    return await _inspect_definition(row, context, session, settings, test=False)


@router.delete("/{tool_id}", status_code=204)
async def delete_tool(
    tool_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    existing = await ToolDefinitionRepository(session, context).get(tool_id)
    if existing is not None:
        _not_managed(existing)
    try:
        deleted = await ToolDefinitionRepository(session, context).delete(tool_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(
            status_code=409,
            detail="Tool is attached to an agent and cannot be deleted; deactivate it instead",
        ) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="Tool not found")
    return Response(status_code=204)


assist_router = APIRouter(prefix="/admin/tool-assist", tags=["admin-tools"])


class GeneratePythonToolIn(BaseModel):
    prompt: str = Field(min_length=10, max_length=4000)
    model_id: str | None = None


class GeneratedPythonToolOut(BaseModel):
    name: str
    slug: str
    description: str
    category: str | None
    source_code: str
    settings: dict[str, Any]
    functions: list[str]
    # Set when the sandbox validator rejects the draft; the admin can fix it.
    problem: str | None = None


@assist_router.post("/generate-python", response_model=GeneratedPythonToolOut)
async def generate_python_tool(
    body: GeneratePythonToolIn, context: AdminContext, session: TenantSession
) -> GeneratedPythonToolOut:
    """Draft an editable Python tool from a description. Nothing is saved."""
    from app.billing.enforcement import require_credits_for_run
    from app.db.repositories import clean_category
    from app.teams.assist import slugify
    from app.tools import assist

    await require_credits_for_run(session, context, preview=True)
    try:
        draft = await assist.generate_python_tool(
            session,
            context,
            prompt=body.prompt,
            model_id=body.model_id,
            categories=await ToolDefinitionRepository(session, context).categories(),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("Python tool generation failed")
        raise HTTPException(
            status_code=502, detail="The model could not draft a tool"
        ) from exc
    check = assist.check_source(draft.source_code)
    slug = slugify(draft.name)
    return GeneratedPythonToolOut(
        name=draft.name,
        slug="python-tool" if slug == "team" else slug,
        description=draft.description,
        category=clean_category(draft.category),
        source_code=draft.source_code,
        settings=dict(draft.settings),
        functions=check.functions,
        problem=check.problem,
    )
