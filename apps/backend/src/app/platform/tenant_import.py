"""Cross-tenant import of wings, teams and workflows for platform admins.

Copies the dependency graph (agents, tools, knowledge metadata) into the
destination as drafts. A wing brings its members and custom dashboards, and
starts as a draft. Credential secret values are never copied.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.api.copy_helpers import unique_copy_slug
from app.db.models import Department, WingStatus
from app.db.repositories import (
    AgentRepository,
    KnowledgeRepository,
    TeamRepository,
    ToolDefinitionRepository,
    ToolDefinitionVersionRepository,
    WorkflowRepository,
)
from app.db.wings import WingDashboardRepository, WingRepository, WingTarget
from app.tenancy.context import TenantContext


@dataclass
class ImportCatalogItem:
    id: uuid.UUID
    name: str
    slug: str
    kind: str  # wing | team | workflow
    status: str  # draft | published


@dataclass
class ImportResult:
    agents: dict[str, str] = field(default_factory=dict)
    teams: dict[str, str] = field(default_factory=dict)
    workflows: dict[str, str] = field(default_factory=dict)
    tools: dict[str, str] = field(default_factory=dict)
    knowledge_bases: dict[str, str] = field(default_factory=dict)
    wings: dict[str, str] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "wings": self.wings,
            "agents": self.agents,
            "teams": self.teams,
            "workflows": self.workflows,
            "tools": self.tools,
            "knowledge_bases": self.knowledge_bases,
            "warnings": self.warnings,
            "counts": {
                "wings": len(self.wings),
                "agents": len(self.agents),
                "teams": len(self.teams),
                "workflows": len(self.workflows),
                "tools": len(self.tools),
                "knowledge_bases": len(self.knowledge_bases),
            },
        }


@dataclass
class _AgentSnap:
    config_id: uuid.UUID
    slug: str
    name: str
    description: str | None
    instructions: str
    model_id: str
    temperature: float
    memory_mode: str
    knowledge_base_id: uuid.UUID | None
    tools: list[dict[str, Any]]
    category: str | None = None
    settings: dict[str, Any] | None = None
    guardrails: dict[str, Any] | None = None


@dataclass
class _TeamSnap:
    config_id: uuid.UUID
    slug: str
    name: str
    description: str | None
    instructions: str
    mode: str
    model_id: str
    temperature: float
    member_config_ids: list[uuid.UUID]
    tools: list[dict[str, Any]]
    settings: dict[str, Any] | None = None


@dataclass
class _WorkflowSnap:
    config_id: uuid.UUID
    slug: str
    name: str
    description: str | None
    mode: str
    steps: list[dict[str, Any]]


@dataclass
class _ToolSnap:
    definition_id: uuid.UUID
    values: dict[str, Any]
    version: dict[str, Any] | None  # tenant_python published/draft payload


@dataclass
class _KnowledgeSnap:
    base_id: uuid.UUID
    name: str
    config: dict[str, Any]
    sources: list[dict[str, Any]]


@dataclass
class _WingSnap:
    wing_id: uuid.UUID
    slug: str
    name: str
    designation: str
    intro: str
    department: str | None
    category: str | None
    avatar_url: str | None
    kpis: list[dict[str, Any]]
    members: list[tuple[str, uuid.UUID]]
    dashboards: list[dict[str, Any]]


@dataclass
class ImportBundle:
    agents: dict[uuid.UUID, _AgentSnap] = field(default_factory=dict)
    teams: dict[uuid.UUID, _TeamSnap] = field(default_factory=dict)
    workflows: dict[uuid.UUID, _WorkflowSnap] = field(default_factory=dict)
    tools: dict[uuid.UUID, _ToolSnap] = field(default_factory=dict)
    knowledge_bases: dict[uuid.UUID, _KnowledgeSnap] = field(default_factory=dict)
    wings: dict[uuid.UUID, _WingSnap] = field(default_factory=dict)
    had_credentials: bool = False


def _binding_dict(binding: Any) -> dict[str, Any]:
    return {
        "tool_key": binding.tool_key,
        "tool_definition_id": binding.tool_definition_id,
        "config": dict(binding.config or {}),
        "credential_id": binding.credential_id,
    }


async def list_tenant_catalog(
    session: AsyncSession, context: TenantContext
) -> list[ImportCatalogItem]:
    """List wings, teams and workflows available to pick for import."""
    items: list[ImportCatalogItem] = []
    for wing in await WingRepository(session, context).list_wings():
        items.append(
            ImportCatalogItem(
                id=wing.id,
                name=wing.name,
                slug=wing.slug,
                kind="wing",
                status=wing.status.value,
            )
        )
    for config in await TeamRepository(session, context).list_configs():
        items.append(
            ImportCatalogItem(
                id=config.id,
                name=config.name,
                slug=config.slug,
                kind="team",
                status="published" if config.published_version_id else "draft",
            )
        )
    for config in await WorkflowRepository(session, context).list_configs():
        items.append(
            ImportCatalogItem(
                id=config.id,
                name=config.name,
                slug=config.slug,
                kind="workflow",
                status="published" if config.published_version_id else "draft",
            )
        )
    items.sort(key=lambda item: (item.kind, item.name.lower()))
    return items


async def _allocate_slug(
    preferred: str, is_taken: Any
) -> str:
    if not await is_taken(preferred):
        return preferred
    return await unique_copy_slug(preferred, is_taken)


async def _collect_tool(
    session: AsyncSession, context: TenantContext, bundle: ImportBundle, tool_id: uuid.UUID
) -> None:
    if tool_id in bundle.tools:
        return
    row = await ToolDefinitionRepository(session, context).get(tool_id)
    if row is None:
        return
    if row.credential_id is not None:
        bundle.had_credentials = True
    values = {
        "name": row.name,
        "slug": row.slug,
        "description": row.description,
        "kind": row.kind,
        "http_method": row.http_method,
        "base_url": row.base_url,
        "path": row.path,
        "request_schema": dict(row.request_schema or {}),
        "response_description": row.response_description,
        "response_schema": row.response_schema,
        "headers": dict(row.headers or {}),
        "config": dict(row.config or {}),
        "credential_id": None,
        "approval_required": row.approval_required,
        "active": row.active,
        "category": row.category,
    }
    version_payload: dict[str, Any] | None = None
    if row.kind == "tenant_python":
        versions = ToolDefinitionVersionRepository(session, context)
        source_version = None
        if row.published_version_id:
            source_version = await versions.get(row.published_version_id)
        if source_version is None:
            source_version = await versions.latest_draft(row.id)
        if source_version is not None:
            version_payload = {
                "source_code": source_version.source_code,
                "dependencies": list(source_version.dependencies or []),
                "capabilities": list(source_version.capabilities or []),
                "settings": dict(source_version.settings or {}),
            }
        else:
            config = dict(row.config or {})
            version_payload = {
                "source_code": str(config.get("source_code") or ""),
                "dependencies": list(config.get("dependencies") or []),
                "capabilities": list(config.get("capabilities") or []),
                "settings": dict(config.get("settings") or {}),
            }
        values["config"] = {
            **dict(values["config"]),
            **version_payload,
            "version_status": "draft",
        }
    bundle.tools[tool_id] = _ToolSnap(
        definition_id=tool_id, values=values, version=version_payload
    )


async def _collect_knowledge(
    session: AsyncSession, context: TenantContext, bundle: ImportBundle, base_id: uuid.UUID
) -> None:
    if base_id in bundle.knowledge_bases:
        return
    knowledge = KnowledgeRepository(session, context)
    base = await knowledge.get_base(base_id)
    if base is None:
        return
    sources = [
        {
            "kind": source.kind,
            "uri": source.uri,
            "metadata": dict(source.metadata_ or {}),
        }
        for source in await knowledge.list_sources(base_id)
    ]
    bundle.knowledge_bases[base_id] = _KnowledgeSnap(
        base_id=base_id,
        name=base.name,
        config=dict(base.config or {}),
        sources=sources,
    )


async def _collect_agent(
    session: AsyncSession, context: TenantContext, bundle: ImportBundle, agent_id: uuid.UUID
) -> None:
    if agent_id in bundle.agents:
        return
    repo = AgentRepository(session, context)
    config = await repo.get_config(agent_id)
    if config is None:
        raise LookupError(f"Agent not found: {agent_id}")
    draft = await repo.get_latest_draft(agent_id)
    published = (
        await repo.get_version(config.published_version_id, allow_draft=False)
        if config.published_version_id
        else None
    )
    editable = draft or published
    if editable is None:
        raise LookupError(f"Agent has no version to import: {config.slug}")

    knowledge_base_id = None
    if editable.team_config and editable.team_config.get("knowledge_base_id"):
        knowledge_base_id = uuid.UUID(str(editable.team_config["knowledge_base_id"]))
        await _collect_knowledge(session, context, bundle, knowledge_base_id)

    tools = [_binding_dict(binding) for binding in await repo.bindings(editable.id)]
    for tool in tools:
        if tool.get("credential_id"):
            bundle.had_credentials = True
        definition_id = tool.get("tool_definition_id")
        if definition_id:
            await _collect_tool(session, context, bundle, definition_id)

    bundle.agents[agent_id] = _AgentSnap(
        config_id=agent_id,
        slug=config.slug,
        name=config.name,
        description=config.description,
        instructions=editable.instructions,
        model_id=editable.model_id,
        temperature=editable.temperature,
        memory_mode=editable.memory_mode,
        knowledge_base_id=knowledge_base_id,
        tools=tools,
        category=config.category,
        settings=dict(editable.settings or {}) or None,
        guardrails=(
            dict(editable.team_config["guardrails"])
            if isinstance((editable.team_config or {}).get("guardrails"), dict)
            else None
        ),
    )


async def _collect_team(
    session: AsyncSession, context: TenantContext, bundle: ImportBundle, team_id: uuid.UUID
) -> None:
    if team_id in bundle.teams:
        return
    repo = TeamRepository(session, context)
    config = await repo.get_config(team_id)
    if config is None:
        raise LookupError(f"Team not found: {team_id}")
    draft = await repo.get_latest_draft(team_id)
    published = (
        await repo.get_version(config.published_version_id)
        if config.published_version_id
        else None
    )
    editable = draft or published
    if editable is None:
        raise LookupError(f"Team has no version to import: {config.slug}")

    members = await repo.members(editable.id)
    member_ids = [member.agent_config_id for member in members]
    for member_id in member_ids:
        await _collect_agent(session, context, bundle, member_id)

    tools = [_binding_dict(binding) for binding in await repo.bindings(editable.id)]
    for tool in tools:
        if tool.get("credential_id"):
            bundle.had_credentials = True
        definition_id = tool.get("tool_definition_id")
        if definition_id:
            await _collect_tool(session, context, bundle, definition_id)

    bundle.teams[team_id] = _TeamSnap(
        config_id=team_id,
        slug=config.slug,
        name=config.name,
        description=config.description,
        instructions=editable.instructions,
        mode=editable.mode,
        model_id=editable.model_id,
        temperature=editable.temperature,
        member_config_ids=member_ids,
        tools=tools,
        settings=editable.settings,
    )


async def _collect_workflow(
    session: AsyncSession, context: TenantContext, bundle: ImportBundle, workflow_id: uuid.UUID
) -> None:
    if workflow_id in bundle.workflows:
        return
    repo = WorkflowRepository(session, context)
    config = await repo.get_config(workflow_id)
    if config is None:
        raise LookupError(f"Workflow not found: {workflow_id}")
    draft = await repo.get_latest_draft(workflow_id)
    published = (
        await repo.get_version(config.published_version_id)
        if config.published_version_id
        else None
    )
    editable = draft or published
    if editable is None:
        raise LookupError(f"Workflow has no version to import: {config.slug}")

    steps_out: list[dict[str, Any]] = []
    for step in await repo.step_inputs(editable.id):
        kind = step["target_type"]
        if kind == "agents":
            for agent_id in step["agent_config_ids"]:
                await _collect_agent(session, context, bundle, agent_id)
        elif step.get("target_config_id") is None:
            continue
        elif kind == "agent":
            await _collect_agent(session, context, bundle, step["target_config_id"])
        elif kind == "team":
            await _collect_team(session, context, bundle, step["target_config_id"])
        elif kind == "tool":
            await _collect_tool(session, context, bundle, step["target_config_id"])
        steps_out.append(step)

    bundle.workflows[workflow_id] = _WorkflowSnap(
        config_id=workflow_id,
        slug=config.slug,
        name=config.name,
        description=config.description,
        mode=editable.mode,
        steps=steps_out,
    )


async def _collect_wing(
    session: AsyncSession, context: TenantContext, bundle: ImportBundle, wing_id: uuid.UUID
) -> None:
    if wing_id in bundle.wings:
        return
    wings = WingRepository(session, context)
    wing = await wings.get(wing_id)
    if wing is None:
        raise LookupError(f"Wing not found: {wing_id}")
    members: list[tuple[str, uuid.UUID]] = []
    for member in await wings.list_members(wing_id):
        if member.target_type == "team":
            await _collect_team(session, context, bundle, member.config_id)
        elif member.target_type == "workflow":
            await _collect_workflow(session, context, bundle, member.config_id)
        else:
            await _collect_tool(session, context, bundle, member.config_id)
        members.append((member.target_type, member.config_id))
    dashboards: list[dict[str, Any]] = []
    for dashboard in await WingDashboardRepository(session, context).list(wing_id):
        targets = [dict(item) for item in dashboard.allowed_targets or []]
        for target in targets:
            if target.get("type") == "agent":
                try:
                    await _collect_agent(session, context, bundle, uuid.UUID(str(target["id"])))
                except (LookupError, ValueError):
                    continue
        dashboards.append(
            {
                "name": dashboard.name,
                "icon": dashboard.icon,
                "html": dashboard.html,
                "allowed_targets": targets,
            }
        )
    department = (
        await session.get(Department, wing.department_id) if wing.department_id else None
    )
    bundle.wings[wing_id] = _WingSnap(
        wing_id=wing_id,
        slug=wing.slug,
        name=wing.name,
        designation=wing.designation,
        intro=wing.intro,
        department=department.name if department is not None else None,
        category=wing.category,
        avatar_url=wing.avatar_url,
        kpis=[dict(item) for item in wing.kpis or []],
        members=members,
        dashboards=dashboards,
    )


async def collect_import_bundle(
    session: AsyncSession,
    context: TenantContext,
    *,
    team_ids: list[uuid.UUID],
    workflow_ids: list[uuid.UUID],
    wing_ids: list[uuid.UUID] | None = None,
) -> ImportBundle:
    if not team_ids and not workflow_ids and not wing_ids:
        raise ValueError("Select at least one wing, team or workflow to import")
    bundle = ImportBundle()
    for wing_id in wing_ids or []:
        await _collect_wing(session, context, bundle, wing_id)
    for team_id in team_ids:
        await _collect_team(session, context, bundle, team_id)
    for workflow_id in workflow_ids:
        await _collect_workflow(session, context, bundle, workflow_id)
    return bundle


def _remap_tools(
    tools: list[dict[str, Any]],
    tool_map: dict[uuid.UUID, uuid.UUID],
    warnings: list[str],
) -> list[dict[str, Any]]:
    remapped: list[dict[str, Any]] = []
    for tool in tools:
        item = {
            "tool_key": tool.get("tool_key"),
            "tool_definition_id": None,
            "config": dict(tool.get("config") or {}),
            "credential_id": None,
        }
        if tool.get("credential_id"):
            warnings.append("Stripped credential bindings from imported tools")
        definition_id = tool.get("tool_definition_id")
        if definition_id:
            mapped = tool_map.get(definition_id)
            if mapped is None:
                warnings.append(
                    f"Skipped tool definition binding {definition_id} (not imported)"
                )
                continue
            item["tool_definition_id"] = mapped
        remapped.append(item)
    # Deduplicate warning noise
    return remapped


def _imported_model(model_id: str, warnings: list[str]) -> str | None:
    """Workspace models (and their keys) stay in their own tenant: use the target's default."""
    from app.llms.service import parse_llm_model_id

    if parse_llm_model_id(model_id) is None:
        return model_id
    warnings.append(
        "Workspace models are not copied; imported agents and teams use this "
        "workspace's default model"
    )
    return None


async def materialize_import_bundle(
    session: AsyncSession,
    context: TenantContext,
    bundle: ImportBundle,
) -> ImportResult:
    result = ImportResult()
    if bundle.had_credentials:
        result.warnings.append(
            "Credential references were stripped; re-attach credentials in the destination tenant."
        )

    tool_map: dict[uuid.UUID, uuid.UUID] = {}
    tools_repo = ToolDefinitionRepository(session, context)
    versions_repo = ToolDefinitionVersionRepository(session, context)
    for old_id, snap in bundle.tools.items():
        values = dict(snap.values)
        values["credential_id"] = None

        async def slug_taken(slug: str, *, _repo=tools_repo) -> bool:
            return await _repo.get_by_slug(slug) is not None

        values["slug"] = await _allocate_slug(snap.values["slug"], slug_taken)
        if values["kind"] == "tenant_python":
            values["config"] = {
                **dict(values.get("config") or {}),
                "version_status": "draft",
            }
        created = await tools_repo.create(values)
        if values["kind"] == "tenant_python" and snap.version is not None:
            draft = await versions_repo.upsert_draft(
                tool_definition_id=created.id,
                source_code=str(snap.version.get("source_code") or ""),
                dependencies=list(snap.version.get("dependencies") or []),
                capabilities=list(snap.version.get("capabilities") or []),
                settings=dict(snap.version.get("settings") or {}),
                created_by=context.user_id,
            )
            published = await versions_repo.publish(draft.id, created)
            if published is None:
                result.warnings.append(
                    f"Could not publish imported Python tool '{created.slug}'"
                )
        tool_map[old_id] = created.id
        result.tools[str(old_id)] = str(created.id)

    kb_map: dict[uuid.UUID, uuid.UUID] = {}
    knowledge = KnowledgeRepository(session, context)
    for old_id, snap in bundle.knowledge_bases.items():
        base = await knowledge.create_base(name=snap.name, config=snap.config)
        for source in snap.sources:
            await knowledge.create_source(
                knowledge_base_id=base.id,
                kind=source["kind"],
                uri=source["uri"],
                metadata={
                    **dict(source.get("metadata") or {}),
                    "imported": True,
                    "note": "Metadata only — re-upload documents to index in this tenant.",
                },
            )
        if snap.sources:
            result.warnings.append(
                "Knowledge source metadata was copied without document bytes or embeddings; re-upload to index."
            )
        kb_map[old_id] = base.id
        result.knowledge_bases[str(old_id)] = str(base.id)

    # Deduplicate knowledge warning
    if any("Knowledge source metadata" in w for w in result.warnings):
        result.warnings = [
            w
            for i, w in enumerate(result.warnings)
            if "Knowledge source metadata" not in w
            or i == next(
                j
                for j, x in enumerate(result.warnings)
                if "Knowledge source metadata" in x
            )
        ]

    agent_map: dict[uuid.UUID, uuid.UUID] = {}
    agents = AgentRepository(session, context)
    for old_id, snap in bundle.agents.items():

        async def agent_slug_taken(slug: str, *, _repo=agents) -> bool:
            return await _repo.get_config_by_slug(slug) is not None

        config = await agents.create_config(
            slug=await _allocate_slug(snap.slug, agent_slug_taken),
            name=snap.name,
            description=snap.description,
            category=snap.category,
        )
        tools = _remap_tools(snap.tools, tool_map, result.warnings)
        kb_id = kb_map.get(snap.knowledge_base_id) if snap.knowledge_base_id else None
        await agents.create_draft(
            config_id=config.id,
            instructions=snap.instructions,
            model_id=_imported_model(snap.model_id, result.warnings),
            temperature=snap.temperature,
            memory_mode=snap.memory_mode,
            tools=tools,
            knowledge_base_id=kb_id,
            guardrails=snap.guardrails,
            settings=snap.settings,
        )
        agent_map[old_id] = config.id
        result.agents[str(old_id)] = str(config.id)

    team_map: dict[uuid.UUID, uuid.UUID] = {}
    teams = TeamRepository(session, context)
    for old_id, snap in bundle.teams.items():

        async def team_slug_taken(slug: str, *, _repo=teams) -> bool:
            return await _repo.get_config_by_slug(slug) is not None

        config = await teams.create_config(
            slug=await _allocate_slug(snap.slug, team_slug_taken),
            name=snap.name,
            description=snap.description,
        )
        member_ids = []
        for member_id in snap.member_config_ids:
            mapped = agent_map.get(member_id)
            if mapped is None:
                raise LookupError(f"Missing imported agent for team member {member_id}")
            member_ids.append(mapped)
        tools = _remap_tools(snap.tools, tool_map, result.warnings)
        await teams.create_draft(
            config_id=config.id,
            instructions=snap.instructions,
            mode=snap.mode,
            model_id=_imported_model(snap.model_id, result.warnings),
            temperature=snap.temperature,
            member_config_ids=member_ids,
            tools=tools,
            settings=snap.settings,
        )
        team_map[old_id] = config.id
        result.teams[str(old_id)] = str(config.id)

    workflow_map: dict[uuid.UUID, uuid.UUID] = {}
    workflows = WorkflowRepository(session, context)
    for old_id, snap in bundle.workflows.items():

        async def workflow_slug_taken(slug: str, *, _repo=workflows) -> bool:
            return await _repo.get_config_by_slug(slug) is not None

        config = await workflows.create_config(
            slug=await _allocate_slug(snap.slug, workflow_slug_taken),
            name=snap.name,
            description=snap.description,
        )
        steps = []
        for step in snap.steps:
            kind = step["target_type"]
            if kind == "agents":
                mapped_agents = [agent_map.get(agent_id) for agent_id in step["agent_config_ids"]]
                if any(agent_id is None for agent_id in mapped_agents):
                    raise LookupError(f"Missing imported agent for flow step {step['name']}")
                steps.append(step | {"agent_config_ids": mapped_agents})
                continue
            target_map = {"agent": agent_map, "team": team_map, "tool": tool_map}[kind]
            mapped = target_map.get(step["target_config_id"])
            if mapped is None:
                raise LookupError(f"Missing imported target for flow step {step['name']}")
            steps.append(step | {"target_config_id": mapped})
        if steps:
            await workflows.create_draft(
                config_id=config.id,
                mode=snap.mode,
                steps=steps,
            )
        workflow_map[old_id] = config.id
        result.workflows[str(old_id)] = str(config.id)

    await _materialize_wings(
        session,
        context,
        bundle,
        result,
        {"team": team_map, "workflow": workflow_map, "tool": tool_map, "agent": agent_map},
    )

    # Collapse duplicate credential strip warnings
    seen: set[str] = set()
    unique_warnings: list[str] = []
    for warning in result.warnings:
        if warning in seen:
            continue
        seen.add(warning)
        unique_warnings.append(warning)
    result.warnings = unique_warnings
    return result


async def _materialize_wings(
    session: AsyncSession,
    context: TenantContext,
    bundle: ImportBundle,
    result: ImportResult,
    maps: dict[str, dict[uuid.UUID, uuid.UUID]],
) -> None:
    """Wings arrive as drafts, with their members and dashboards pointed at the copies.
    Nobody is assigned: an admin in the destination decides who gets each wing."""
    wings = WingRepository(session, context)
    dashboards = WingDashboardRepository(session, context)
    for old_id, snap in bundle.wings.items():
        department_id = None
        if snap.department:
            department_id = (await wings.ensure_department(snap.department)).id
        wing = await wings.create(
            slug=await wings._unique_slug(snap.slug),
            name=snap.name,
            designation=snap.designation,
            intro=snap.intro,
            department_id=department_id,
            category=snap.category,
            avatar_url=snap.avatar_url,
            status=WingStatus.draft,
            kpis=snap.kpis,
        )
        targets = [
            WingTarget(kind, maps[kind][config_id])
            for kind, config_id in snap.members
            if config_id in maps[kind]
        ]
        if len(targets) < len(snap.members):
            result.warnings.append(f"Some members of wing '{snap.name}' could not be copied")
        await wings.set_members(wing.id, targets)
        for board in snap.dashboards:
            allowed: list[dict[str, Any]] = []
            for target in board["allowed_targets"]:
                kind = str(target.get("type") or "")
                try:
                    mapped = maps.get(kind, {}).get(uuid.UUID(str(target.get("id"))))
                except ValueError:
                    mapped = None
                if mapped is not None:
                    allowed.append({"type": kind, "id": str(mapped)})
            if len(allowed) < len(board["allowed_targets"]):
                result.warnings.append(
                    f"Dashboard '{board['name']}' of wing '{snap.name}' lost targets that "
                    "were not copied"
                )
            try:
                await dashboards.create(
                    wing.id,
                    name=board["name"],
                    html=board["html"],
                    icon=board["icon"],
                    allowed_targets=allowed,
                )
            except (LookupError, ValueError) as exc:
                result.warnings.append(f"Dashboard '{board['name']}' was not copied: {exc}")
        result.wings[str(old_id)] = str(wing.id)
