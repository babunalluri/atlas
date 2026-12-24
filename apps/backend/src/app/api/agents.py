import logging
import uuid
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.settings import parse_settings
from app.api.copy_helpers import copy_name, unique_copy_slug
from app.api.schemas import (
    AgentCatalogItemOut,
    AgentCatalogPageOut,
    AgentConfigOut,
    AgentCreateIn,
    AgentRestoreIn,
    AgentUpdateIn,
    AgentVersionOut,
    AgentVersionSummaryOut,
    ToolBindingIn,
)
from app.auth.dependencies import require_roles
from app.db.models import Role, ToolDefinition
from app.db.repositories import AgentRepository
from app.db.session import tenant_session
from app.knowledge.attach import check_ids, ids_from_config
from app.memory.service import check_group as check_memory_group
from app.storages import service as storages_service
from app.tenancy.context import TenantContext

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/admin/agents", tags=["admin-agents"])

_TOOL_KIND_LABELS = {
    "http": "http",
    "openapi": "http",
    "custom_python": "python",
    "tenant_python": "python",
    "python_toolkit": "toolkit",
    "mcp": "mcp",
}


def tool_kind_label(definition_kind: str | None) -> str:
    """How the agent list groups a tool: built-in, http, python, toolkit or mcp."""
    if definition_kind is None:
        return "built-in"
    return _TOOL_KIND_LABELS.get(definition_kind, definition_kind)


def _version_out(version) -> AgentVersionOut:  # type: ignore[no-untyped-def]
    adapter = "agno"
    if version.team_config and version.team_config.get("framework_adapter"):
        adapter = str(version.team_config.get("framework_adapter"))
    return AgentVersionOut(
        id=version.id,
        version=version.version,
        status=version.status.value if hasattr(version.status, "value") else str(version.status),
        instructions=version.instructions,
        model_id=version.model_id,
        temperature=version.temperature,
        memory_mode=version.memory_mode,
        framework_adapter=adapter,  # type: ignore[arg-type]
        settings=parse_settings(version.settings),
        created_at=version.created_at,
    )


def _framework_adapter(team_config: dict | None) -> str:  # type: ignore[type-arg]
    raw = (team_config or {}).get("framework_adapter") if team_config else None
    value = str(raw or "agno").strip() or "agno"
    return value


def _guardrails_out(team_config: dict | None) -> dict[str, bool]:  # type: ignore[type-arg]
    raw = (team_config or {}).get("guardrails") if team_config else None
    raw = raw if isinstance(raw, dict) else {}
    return {
        "prompt_injection": bool(raw.get("prompt_injection")),
        "pii_detection": bool(raw.get("pii_detection")),
        "openai_moderation": bool(raw.get("openai_moderation")),
    }


async def _config_out(repo: AgentRepository, config) -> AgentConfigOut:  # type: ignore[no-untyped-def]
    draft = await repo.get_latest_draft(config.id)
    published = None
    if config.published_version_id:
        published = await repo.get_version(config.published_version_id, allow_draft=False)
    editable = draft or published
    bindings = await repo.bindings(editable.id) if editable else []
    knowledge_base_ids = ids_from_config(editable.team_config if editable else None)
    return AgentConfigOut(
        id=config.id,
        slug=config.slug,
        name=config.name,
        description=config.description,
        category=config.category,
        published_version_id=config.published_version_id,
        updated_at=config.updated_at,
        tools=[
            ToolBindingIn(
                tool_key=binding.tool_key,
                tool_definition_id=binding.tool_definition_id,
                config=binding.config,
                credential_id=binding.credential_id,
            )
            for binding in bindings
        ],
        knowledge_base_id=knowledge_base_ids[0] if knowledge_base_ids else None,
        knowledge_base_ids=knowledge_base_ids,
        framework_adapter=_framework_adapter(editable.team_config if editable else None),  # type: ignore[arg-type]
        guardrails=_guardrails_out(editable.team_config if editable else None),
        draft=_version_out(draft) if draft else None,
        published=_version_out(published) if published else None,
    )



async def _knowledge_ids(
    session: AsyncSession,
    context: TenantContext,
    ids: list[uuid.UUID] | None,
    legacy: uuid.UUID | None,
) -> list[uuid.UUID] | None:
    """The knowledge bases to attach (None: not given), each checked against the workspace."""
    wanted = ids if ids is not None else ([legacy] if legacy else None)
    if wanted is None:
        return None
    try:
        return await check_ids(session, context, wanted)
    except LookupError as exc:
        raise HTTPException(status_code=422, detail="Knowledge base not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


async def _check_storages(session: AsyncSession, context: TenantContext, settings: Any) -> None:
    """Every storage, and the memory group, an agent uses must be this workspace's."""
    if settings is None:
        return
    try:
        await check_memory_group(session, context, settings.memory_group_id)
    except LookupError as exc:
        raise HTTPException(status_code=422, detail="Memory group not found") from exc
    if not settings.storage_ids:
        return
    try:
        settings.storage_ids = await storages_service.check_ids(
            session, context, settings.storage_ids
        )
    except LookupError as exc:
        raise HTTPException(status_code=422, detail="Storage not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/catalog", response_model=AgentCatalogPageOut)
async def list_agent_catalog(
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
    q: str | None = None,
    status: str = "all",
    category: str | None = None,
    page: int = 1,
    page_size: int = 25,
) -> AgentCatalogPageOut:
    """Agents, searched by name, description, category and goal; ``category=""`` means none."""
    repo = AgentRepository(session, context)
    configs, total = await repo.search_configs(
        q=q,
        status=None if status == "all" else status,
        category=category,
        page=page,
        page_size=page_size,
    )
    rows = []
    for config in configs:
        draft = await repo.get_latest_draft(config.id)
        published = (
            await repo.get_version(config.published_version_id, allow_draft=False)
            if config.published_version_id
            else None
        )
        editable = draft or published
        bindings = list(await repo.bindings(editable.id)) if editable else []
        rows.append((config, published, editable, bindings))
    definition_ids = {
        binding.tool_definition_id
        for *_rest, bindings in rows
        for binding in bindings
        if binding.tool_definition_id
    }
    kinds_by_id: dict[uuid.UUID, str] = {}
    if definition_ids:
        kinds_by_id = dict(
            (
                await session.execute(
                    select(ToolDefinition.id, ToolDefinition.kind).where(
                        ToolDefinition.tenant_id == context.tenant_id,
                        ToolDefinition.id.in_(definition_ids),
                    )
                )
            ).all()
        )
    items: list[AgentCatalogItemOut] = []
    for config, published, editable, bindings in rows:
        kinds: dict[str, int] = {}
        for binding in bindings:
            label = tool_kind_label(
                kinds_by_id.get(binding.tool_definition_id) if binding.tool_definition_id else None
            )
            kinds[label] = kinds.get(label, 0) + 1
        items.append(
            AgentCatalogItemOut(
                id=config.id,
                slug=config.slug,
                name=config.name,
                description=config.description,
                category=config.category,
                status="published" if published else "draft",
                model_id=editable.model_id if editable else "openai:gpt-4.1-mini",
                tool_count=len(bindings),
                tool_kinds=kinds,
                published_version=published.version if published else None,
                updated_at=config.updated_at,
            )
        )
    return AgentCatalogPageOut(
        items=items,
        total=total,
        page=max(1, page),
        page_size=min(max(1, page_size), 100),
    )


@router.get("/categories", response_model=list[str])
async def list_agent_categories(
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> list[str]:
    return await AgentRepository(session, context).categories()


@router.get("", response_model=list[AgentConfigOut])
async def list_agents(
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> list[AgentConfigOut]:
    repo = AgentRepository(session, context)
    configs = await repo.list_configs()
    return [await _config_out(repo, config) for config in configs]


@router.post("", response_model=AgentConfigOut, status_code=201)
async def create_agent(
    body: AgentCreateIn,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentConfigOut:
    repo = AgentRepository(session, context)
    if await repo.get_config_by_slug(body.slug) is not None:
        raise HTTPException(status_code=409, detail="An agent with that slug already exists")
    try:
        config = await repo.create_config(
            slug=body.slug, name=body.name, description=body.description, category=body.category
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    knowledge_base_ids = await _knowledge_ids(
        session, context, body.knowledge_base_ids, body.knowledge_base_id
    )
    await _check_storages(session, context, body.settings)
    try:
        await repo.create_draft(
            config_id=config.id,
            instructions=body.instructions,
            model_id=body.model_id,
            temperature=body.temperature,
            memory_mode=body.memory_mode,
            tools=[tool.model_dump() for tool in body.tools],
            knowledge_base_ids=knowledge_base_ids or [],
            framework_adapter=body.framework_adapter,
            guardrails=body.guardrails,
            settings=body.settings,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    refreshed = await repo.get_config(config.id)
    assert refreshed is not None
    return await _config_out(repo, refreshed)


@router.get("/{agent_id}", response_model=AgentConfigOut)
async def get_agent(
    agent_id: uuid.UUID,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentConfigOut:
    repo = AgentRepository(session, context)
    config = await repo.get_config(agent_id)
    if config is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return await _config_out(repo, config)


@router.post("/{agent_id}/clone", response_model=AgentConfigOut, status_code=201)
async def clone_agent(
    agent_id: uuid.UUID,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentConfigOut:
    repo = AgentRepository(session, context)
    source = await repo.get_config(agent_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    draft = await repo.get_latest_draft(agent_id)
    published = (
        await repo.get_version(source.published_version_id, allow_draft=False)
        if source.published_version_id
        else None
    )
    editable = draft or published
    if editable is None:
        raise HTTPException(status_code=400, detail="Agent has no version to clone")

    async def slug_taken(slug: str) -> bool:
        return await repo.get_config_by_slug(slug) is not None

    try:
        new_slug = await unique_copy_slug(source.slug, slug_taken)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    inputs = await repo.draft_inputs(editable)
    config = await repo.create_config(
        slug=new_slug,
        name=copy_name(source.name),
        description=source.description,
        category=source.category,
    )
    try:
        await repo.create_draft(config_id=config.id, **inputs)
    except (LookupError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    refreshed = await repo.get_config(config.id)
    assert refreshed is not None
    return await _config_out(repo, refreshed)


@router.patch("/{agent_id}", response_model=AgentConfigOut)
async def update_agent(
    agent_id: uuid.UUID,
    body: AgentUpdateIn,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentConfigOut:
    repo = AgentRepository(session, context)
    config = await repo.update_config(
        agent_id, name=body.name, description=body.description, category=body.category
    )
    if config is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    await _check_storages(session, context, body.settings)
    version_fields = {
        "instructions": body.instructions,
        "model_id": body.model_id,
        "temperature": body.temperature,
        "memory_mode": body.memory_mode,
        "tools": [tool.model_dump() for tool in body.tools] if body.tools is not None else None,
        "knowledge_base_ids": await _knowledge_ids(
            session, context, body.knowledge_base_ids, body.knowledge_base_id
        ),
        "guardrails": body.guardrails,
        "framework_adapter": body.framework_adapter,
        "settings": body.settings,
    }
    changed = {key: value for key, value in version_fields.items() if value is not None}
    if changed:
        # Start from the latest draft, else the live version, so fields the
        # request leaves out keep their current values.
        source = await repo.get_latest_draft(agent_id)
        if source is None and config.published_version_id:
            source = await repo.get_version(config.published_version_id, allow_draft=False)
        inputs: dict[str, Any] = (
            await repo.draft_inputs(source)
            if source is not None
            else {
                "instructions": "You are a helpful assistant.",
                "model_id": None,
                "temperature": 0.2,
                "memory_mode": "session",
            }
        )
        try:
            await repo.create_draft(config_id=agent_id, **(inputs | changed))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    refreshed = await repo.get_config(agent_id)
    assert refreshed is not None
    return await _config_out(repo, refreshed)


@router.post("/{agent_id}/publish", response_model=AgentConfigOut)
async def publish_agent(
    agent_id: uuid.UUID,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentConfigOut:
    repo = AgentRepository(session, context)
    draft = await repo.get_latest_draft(agent_id)
    if draft is None:
        raise HTTPException(status_code=400, detail="No draft version to publish")
    await repo.publish(draft.id)
    config = await repo.get_config(agent_id)
    assert config is not None
    return await _config_out(repo, config)


@router.get("/{agent_id}/versions", response_model=list[AgentVersionSummaryOut])
async def list_agent_versions(
    agent_id: uuid.UUID,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> list[AgentVersionSummaryOut]:
    repo = AgentRepository(session, context)
    config = await repo.get_config(agent_id)
    if config is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    return [
        AgentVersionSummaryOut(
            id=version.id,
            version=version.version,
            status=version.status.value,
            model_id=version.model_id,
            is_live=config.published_version_id == version.id,
            created_at=version.created_at,
        )
        for version in await repo.list_versions(agent_id)
    ]


@router.get("/{agent_id}/versions/{version_id}", response_model=AgentVersionOut)
async def get_agent_version(
    agent_id: uuid.UUID,
    version_id: uuid.UUID,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentVersionOut:
    repo = AgentRepository(session, context)
    config = await repo.get_config(agent_id)
    if config is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    version = await repo.get_version(version_id, allow_draft=True)
    if version is None or version.agent_config_id != agent_id:
        raise HTTPException(status_code=404, detail="Agent version not found")
    return _version_out(version)


@router.post("/{agent_id}/versions/{version_id}/restore", response_model=AgentConfigOut)
async def restore_agent_version(
    agent_id: uuid.UUID,
    version_id: uuid.UUID,
    body: AgentRestoreIn,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentConfigOut:
    repo = AgentRepository(session, context)
    try:
        await repo.restore_version(agent_id, version_id, as_draft=body.as_draft)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    config = await repo.get_config(agent_id)
    assert config is not None
    return await _config_out(repo, config)


@router.delete("/{agent_id}", status_code=204)
async def delete_agent(
    agent_id: uuid.UUID,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> None:
    repo = AgentRepository(session, context)
    try:
        await repo.delete_config(agent_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(
            status_code=409,
            detail="Agent is referenced by sessions or schedules and cannot be deleted",
        ) from exc


class AgentTestIn(BaseModel):
    input: str = Field(min_length=1, max_length=8000)
    # The draft being edited (falls back to live), or the live version.
    version: Literal["draft", "published"] = "draft"


class AgentTestToolCallOut(BaseModel):
    name: str
    arguments: str
    error: bool = False


class AgentTestOut(BaseModel):
    version: int
    status: Literal["completed", "paused"]
    content: str
    tool_calls: list[AgentTestToolCallOut] = Field(default_factory=list)
    input_tokens: int | None = None
    output_tokens: int | None = None
    duration_ms: int | None = None


@router.post("/{agent_id}/test", response_model=AgentTestOut)
async def test_agent(
    agent_id: uuid.UUID,
    body: AgentTestIn,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> AgentTestOut:
    """Run the agent once on ``input`` and return its reply, tool calls and usage."""
    from app.agents import test_run
    from app.billing.enforcement import require_credits_for_run

    repo = AgentRepository(session, context)
    config = await repo.get_config(agent_id)
    if config is None:
        raise HTTPException(status_code=404, detail="Agent not found")
    version = await repo.get_latest_draft(agent_id) if body.version == "draft" else None
    if version is None and config.published_version_id:
        version = await repo.get_version(config.published_version_id, allow_draft=False)
    if version is None:
        raise HTTPException(status_code=400, detail="This agent has no version to test")
    await require_credits_for_run(session, context, preview=True)
    try:
        result = await test_run.run_agent_test(session, context, version.id, body.input)
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail="The test run took too long") from exc
    except (LookupError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("Agent test run failed")
        raise HTTPException(
            status_code=502, detail=f"The test run failed ({type(exc).__name__})"
        ) from exc
    return AgentTestOut(
        version=version.version,
        status=result.status,  # type: ignore[arg-type]
        content=result.content,
        tool_calls=[
            AgentTestToolCallOut(name=c.name, arguments=c.arguments, error=c.error)
            for c in result.tool_calls
        ],
        input_tokens=result.input_tokens,
        output_tokens=result.output_tokens,
        duration_ms=result.duration_ms,
    )


# ---- AI Agent Generator -----------------------------------------------------------------

assist_router = APIRouter(prefix="/admin/agent-assist", tags=["admin-agents"])


class GenerateAgentIn(BaseModel):
    prompt: str = Field(min_length=10, max_length=4000)
    model_id: str | None = None


class GeneratedAgentOut(BaseModel):
    name: str
    slug: str
    description: str
    category: str | None
    instructions: str
    goal: str
    expected_output: str
    tool_definition_ids: list[uuid.UUID]


@assist_router.post("/generate", response_model=GeneratedAgentOut)
async def generate_agent(
    body: GenerateAgentIn,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> GeneratedAgentOut:
    """Fill in a new agent's form from a description. Nothing is saved."""
    from app.agents import assist
    from app.billing.enforcement import require_credits_for_run
    from app.db.repositories import clean_category
    from app.teams.assist import slugify

    await require_credits_for_run(session, context, preview=True)
    tools = [
        {"id": str(row.id), "name": row.name, "description": row.description or ""}
        for row in (
            await session.scalars(
                select(ToolDefinition)
                .where(ToolDefinition.tenant_id == context.tenant_id, ToolDefinition.active)
                .order_by(ToolDefinition.name)
            )
        ).all()
    ]
    try:
        draft = await assist.generate_agent(
            session,
            context,
            prompt=body.prompt,
            model_id=body.model_id,
            tools=tools,
            categories=await AgentRepository(session, context).categories(),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("Agent generation failed")
        raise HTTPException(status_code=502, detail="The model could not draft an agent") from exc
    slug = slugify(draft.name)
    return GeneratedAgentOut(
        name=draft.name,
        slug="agent" if slug == "team" else slug,
        description=draft.description,
        category=clean_category(draft.category),
        instructions=draft.instructions,
        goal=draft.goal,
        expected_output=draft.expected_output,
        tool_definition_ids=[uuid.UUID(value) for value in draft.tool_ids],
    )
