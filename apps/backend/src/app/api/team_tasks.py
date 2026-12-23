"""Command-style task features for teams.

- Templates: save a team as a reusable template, start a new team from one.
- AI help: draft a whole team from a description; rephrase instructions.
- Convert to agent: a new agent with the team's instructions and tools.

Paths live outside ``/admin/teams/{team_id}`` where they would clash with it.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.copy_helpers import unique_copy_slug
from app.api.schemas import TeamConfigOut
from app.api.teams import team_config_out
from app.auth.dependencies import require_roles
from app.db.models import AgentConfig, Role, TeamTemplate, TeamVersion, ToolDefinition
from app.db.repositories import AgentRepository, TeamRepository, new_id, validate_slug
from app.db.session import tenant_session
from app.teams import assist
from app.teams.assist import DEFAULT_ASSIST_MODEL, MAX_PROMPT_CHARS, MAX_REPHRASE_CHARS
from app.teams.settings import SuggestiveAction, TeamMode, parse_settings
from app.tenancy.context import TenantContext

logger = logging.getLogger(__name__)

AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session)]

router = APIRouter(prefix="/admin/teams", tags=["admin-teams"])
templates_router = APIRouter(prefix="/admin/team-templates", tags=["admin-teams"])
assist_router = APIRouter(prefix="/admin/team-assist", tags=["admin-teams"])

MAX_TEMPLATES = 200
SLUG_PATTERN = r"^[a-z0-9]+(?:-[a-z0-9]+)*$"


# ---- shared ---------------------------------------------------------------------


async def _editable(repo: TeamRepository, team_id: uuid.UUID) -> tuple[Any, TeamVersion]:
    config = await repo.get_config(team_id)
    if config is None:
        raise HTTPException(status_code=404, detail="Team not found")
    version = await repo.get_latest_draft(team_id)
    if version is None and config.published_version_id:
        version = await repo.get_version(config.published_version_id)
    if version is None:
        raise HTTPException(status_code=400, detail="Team has no version yet")
    return config, version


def _binding_dicts(bindings: Any) -> list[dict[str, Any]]:
    return [
        {
            "tool_key": binding.tool_key,
            "tool_definition_id": binding.tool_definition_id,
            "config": binding.config or {},
            "credential_id": binding.credential_id,
        }
        for binding in bindings
    ]


def _json_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            **tool,
            "tool_definition_id": str(tool["tool_definition_id"])
            if tool.get("tool_definition_id")
            else None,
            "credential_id": str(tool["credential_id"]) if tool.get("credential_id") else None,
        }
        for tool in tools
    ]


def _uuid_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            **tool,
            "tool_definition_id": uuid.UUID(tool["tool_definition_id"])
            if tool.get("tool_definition_id")
            else None,
            "credential_id": (
                uuid.UUID(tool["credential_id"]) if tool.get("credential_id") else None
            ),
        }
        for tool in tools
    ]


# ---- templates --------------------------------------------------------------------


class TemplateFromTeamIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = Field(default=None, max_length=2000)
    category: str | None = Field(default=None, max_length=100)


class TemplateOut(BaseModel):
    id: uuid.UUID
    name: str
    description: str
    category: str | None
    mode: str
    model_id: str
    member_count: int
    tool_count: int
    created_by: str
    created_at: datetime


class TemplateUseIn(BaseModel):
    slug: str = Field(pattern=SLUG_PATTERN, max_length=64)
    name: str = Field(min_length=1, max_length=255)


def _template_out(row: TeamTemplate) -> TemplateOut:
    payload = row.payload or {}
    return TemplateOut(
        id=row.id,
        name=row.name,
        description=row.description,
        category=row.category,
        mode=str(payload.get("mode") or "coordinate"),
        model_id=str(payload.get("model_id") or ""),
        member_count=len(payload.get("member_config_ids") or []),
        tool_count=len(payload.get("tools") or []),
        created_by=row.created_by,
        created_at=row.created_at,
    )


@router.post("/{team_id}/template", response_model=TemplateOut, status_code=201)
async def save_team_as_template(
    team_id: uuid.UUID, body: TemplateFromTeamIn, context: AdminContext, session: TenantSession
) -> TemplateOut:
    repo = TeamRepository(session, context)
    config, version = await _editable(repo, team_id)
    count = len(
        (
            await session.scalars(
                select(TeamTemplate.id).where(TeamTemplate.tenant_id == context.tenant_id)
            )
        ).all()
    )
    if count >= MAX_TEMPLATES:
        raise HTTPException(status_code=400, detail=f"At most {MAX_TEMPLATES} templates")
    row = TeamTemplate(
        id=new_id(),
        tenant_id=context.tenant_id,
        name=body.name or config.name,
        description=body.description if body.description is not None else config.description or "",
        category=body.category,
        payload={
            "description": config.description,
            "instructions": version.instructions,
            "mode": version.mode,
            "model_id": version.model_id,
            "temperature": version.temperature,
            "settings": version.settings,
            "member_config_ids": [
                str(member.agent_config_id) for member in await repo.members(version.id)
            ],
            "tools": _json_tools(_binding_dicts(await repo.bindings(version.id))),
            "source_team_id": str(config.id),
        },
        created_by=context.user_id,
    )
    session.add(row)
    await session.flush()
    await repo.audit(
        action="team.template.create",
        resource_type="team_template",
        resource_id=str(row.id),
        details={"team_id": str(config.id)},
    )
    await session.refresh(row)
    return _template_out(row)


@templates_router.get("", response_model=list[TemplateOut])
async def list_team_templates(context: AdminContext, session: TenantSession) -> list[TemplateOut]:
    rows = await session.scalars(
        select(TeamTemplate)
        .where(TeamTemplate.tenant_id == context.tenant_id)
        .order_by(TeamTemplate.name)
    )
    return [_template_out(row) for row in rows.all()]


async def _template(session: AsyncSession, context: TenantContext, template_id: uuid.UUID):
    row = await session.get(TeamTemplate, template_id)
    if row is None or row.tenant_id != context.tenant_id:
        raise HTTPException(status_code=404, detail="Template not found")
    return row


@templates_router.delete("/{template_id}", status_code=204)
async def delete_team_template(
    template_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    row = await _template(session, context, template_id)
    await session.delete(row)
    await TeamRepository(session, context).audit(
        action="team.template.delete",
        resource_type="team_template",
        resource_id=str(template_id),
        details={},
    )
    return Response(status_code=204)


@templates_router.post("/{template_id}/use", response_model=TeamConfigOut, status_code=201)
async def create_team_from_template(
    template_id: uuid.UUID, body: TemplateUseIn, context: AdminContext, session: TenantSession
) -> TeamConfigOut:
    """A new draft team from a template. Agents that no longer exist are left out."""
    row = await _template(session, context, template_id)
    payload = row.payload or {}
    repo = TeamRepository(session, context)
    if await repo.get_config_by_slug(body.slug) is not None:
        raise HTTPException(status_code=409, detail="A team with that slug already exists")
    wanted = [uuid.UUID(value) for value in payload.get("member_config_ids") or []]
    existing = set(
        (
            await session.scalars(
                select(AgentConfig.id).where(
                    AgentConfig.tenant_id == context.tenant_id, AgentConfig.id.in_(wanted)
                )
            )
        ).all()
    ) if wanted else set()
    tool_ids = [
        uuid.UUID(tool["tool_definition_id"])
        for tool in payload.get("tools") or []
        if tool.get("tool_definition_id")
    ]
    live_tools = set(
        (
            await session.scalars(
                select(ToolDefinition.id).where(
                    ToolDefinition.tenant_id == context.tenant_id, ToolDefinition.id.in_(tool_ids)
                )
            )
        ).all()
    ) if tool_ids else set()
    tools = [
        tool
        for tool in _uuid_tools(payload.get("tools") or [])
        if tool.get("tool_definition_id") is None or tool["tool_definition_id"] in live_tools
    ]
    config = await repo.create_config(
        slug=body.slug, name=body.name, description=payload.get("description") or row.description
    )
    try:
        await repo.create_draft(
            config_id=config.id,
            instructions=str(payload.get("instructions") or ""),
            mode=str(payload.get("mode") or "coordinate"),
            model_id=str(payload.get("model_id") or DEFAULT_ASSIST_MODEL),
            temperature=float(payload.get("temperature") or 0.2),
            member_config_ids=[member for member in wanted if member in existing],
            tools=tools,
            settings=payload.get("settings"),
        )
    except (LookupError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await repo.audit(
        action="team.template.use",
        resource_type="team",
        resource_id=str(config.id),
        details={"template_id": str(template_id)},
    )
    return await team_config_out(repo, config)


# ---- convert to agent -----------------------------------------------------------------


class ConvertToAgentIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    slug: str | None = Field(default=None, pattern=SLUG_PATTERN, max_length=64)


class ConvertToAgentOut(BaseModel):
    agent_id: uuid.UUID
    slug: str
    name: str


def agent_instructions(instructions: str, settings: Any) -> str:
    """The team's instructions, with its expected output and criteria folded in."""
    parts = [instructions.strip()]
    if settings.expected_output.strip():
        parts.append(f"## Expected output\n{settings.expected_output.strip()}")
    if settings.success_criteria.strip():
        parts.append(f"## Success criteria\n{settings.success_criteria.strip()}")
    return "\n\n".join(part for part in parts if part)


@router.post("/{team_id}/convert-to-agent", response_model=ConvertToAgentOut, status_code=201)
async def convert_team_to_agent(
    team_id: uuid.UUID, body: ConvertToAgentIn, context: AdminContext, session: TenantSession
) -> ConvertToAgentOut:
    """A new draft agent with this team's instructions, model and tools.

    The team itself is not changed. Member agents are not copied: an agent
    has no members.
    """
    teams = TeamRepository(session, context)
    config, version = await _editable(teams, team_id)
    agents = AgentRepository(session, context)

    if body.slug:
        slug = validate_slug(body.slug)
        if await agents.get_config_by_slug(slug) is not None:
            raise HTTPException(status_code=409, detail="An agent with that slug already exists")
    else:

        async def taken(candidate: str) -> bool:
            return await agents.get_config_by_slug(candidate) is not None

        slug = config.slug if not await taken(config.slug) else await unique_copy_slug(
            config.slug, taken
        )
    name = body.name or config.name
    agent = await agents.create_config(slug=slug, name=name, description=config.description)
    try:
        await agents.create_draft(
            config_id=agent.id,
            instructions=agent_instructions(version.instructions, parse_settings(version.settings)),
            model_id=version.model_id,
            temperature=version.temperature,
            tools=_binding_dicts(await teams.bindings(version.id)),
        )
    except (LookupError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await teams.audit(
        action="team.convert_to_agent",
        resource_type="agent",
        resource_id=str(agent.id),
        details={"team_id": str(config.id), "team_version": version.version},
    )
    return ConvertToAgentOut(agent_id=agent.id, slug=slug, name=name)


# ---- AI help --------------------------------------------------------------------------


class GenerateIn(BaseModel):
    prompt: str = Field(min_length=10, max_length=MAX_PROMPT_CHARS)
    model_id: str = DEFAULT_ASSIST_MODEL


class GeneratedTeamOut(BaseModel):
    name: str
    slug: str
    description: str
    mode: TeamMode
    instructions: str
    expected_output: str
    success_criteria: str
    member_config_ids: list[uuid.UUID]
    tool_definition_ids: list[uuid.UUID]
    suggestive_actions: list[SuggestiveAction]


class RephraseIn(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_REPHRASE_CHARS)
    kind: assist.RephraseKind = "instructions"
    subject: assist.RephraseSubject = "team"
    model_id: str = DEFAULT_ASSIST_MODEL


class RephraseOut(BaseModel):
    text: str


async def _require_credits(session: AsyncSession, context: TenantContext) -> None:
    from app.billing.enforcement import require_credits_for_run

    await require_credits_for_run(session, context, preview=True)


@assist_router.post("/generate", response_model=GeneratedTeamOut)
async def generate_team(
    body: GenerateIn, context: AdminContext, session: TenantSession
) -> GeneratedTeamOut:
    """Fill in a new team's form from a description. Nothing is saved."""
    await _require_credits(session, context)
    agents = [
        {"id": str(row.id), "name": row.name, "description": row.description or ""}
        for row in await AgentRepository(session, context).list_configs()
    ]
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
        draft = await assist.generate_team(
            session, context, prompt=body.prompt, model_id=body.model_id, agents=agents, tools=tools
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("Team generation failed")
        raise HTTPException(status_code=502, detail="The model could not draft a team") from exc
    return GeneratedTeamOut(
        name=draft.name,
        slug=assist.slugify(draft.name),
        description=draft.description,
        mode=draft.mode,
        instructions=draft.instructions,
        expected_output=draft.expected_output,
        success_criteria=draft.success_criteria,
        member_config_ids=[uuid.UUID(value) for value in draft.member_agent_ids],
        tool_definition_ids=[uuid.UUID(value) for value in draft.tool_ids],
        suggestive_actions=draft.suggestive_actions,
    )


@assist_router.post("/rephrase", response_model=RephraseOut)
async def rephrase_text(
    body: RephraseIn, context: AdminContext, session: TenantSession
) -> RephraseOut:
    await _require_credits(session, context)
    try:
        text = await assist.rephrase(
            session,
            context,
            text=body.text,
            kind=body.kind,
            model_id=body.model_id,
            subject=body.subject,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Rephrase failed")
        raise HTTPException(status_code=502, detail="The model could not rephrase") from exc
    if not text:
        raise HTTPException(status_code=502, detail="The model returned no text")
    return RephraseOut(text=text)
