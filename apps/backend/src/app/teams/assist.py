"""AI help for building teams: draft a team from a description, rephrase text.

Both use the workspace's own model credentials (tenant BYOK first, then the
platform key), through the same model builder that runs agents.
"""

from __future__ import annotations

import re
from types import SimpleNamespace
from typing import Any, Literal, TypeVar

from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.teams.settings import SuggestiveAction, TeamMode
from app.tenancy.context import TenantContext

MAX_PROMPT_CHARS = 4000
MAX_REPHRASE_CHARS = 20_000
MAX_CATALOG_ITEMS = 200

T = TypeVar("T", bound=BaseModel)


class GeneratedTeam(BaseModel):
    """What the model proposes. Ids are checked against the workspace afterwards."""

    name: str = Field(max_length=255)
    description: str = Field(default="", max_length=2000)
    mode: TeamMode = "coordinate"
    instructions: str = Field(max_length=20_000)
    expected_output: str = Field(default="", max_length=8000)
    success_criteria: str = Field(default="", max_length=4000)
    member_agent_ids: list[str] = Field(default_factory=list)
    tool_ids: list[str] = Field(default_factory=list)
    suggestive_actions: list[SuggestiveAction] = Field(default_factory=list, max_length=6)


class RephrasedText(BaseModel):
    text: str


RephraseKind = Literal[
    "instructions", "expected_output", "success_criteria", "description", "goal"
]
RephraseSubject = Literal["team", "agent"]

GENERATE_INSTRUCTIONS = """\
You design AI teams for a business workspace. From the user's description,
propose one team.

- mode: "coordinate" when several specialist agents should work together,
  "route" when one specialist should answer each request, "lite" when a
  single fast model call with tools is enough.
- instructions: clear, numbered guidance for the team leader, in English
  unless the description is in another language.
- expected_output: what a good answer looks like.
- success_criteria: how to tell the answer is right.
- member_agent_ids and tool_ids: choose ONLY ids from the catalog given.
  Leave them empty when nothing fits. Lite teams have no member agents.
- suggestive_actions: up to 4 short prompt shortcuts a user would click.
"""

REPHRASE_INSTRUCTIONS = """\
Rewrite the text so it is clear, specific and well organised for an AI
model to follow. Keep its meaning, facts, names and constraints. Do not add
new requirements. Reply with the rewritten text only.
"""


def slugify(value: str, *, max_len: int = 64) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
    return slug[:max_len].rstrip("-") or "team"


async def run_structured(
    session: AsyncSession,
    context: TenantContext,
    *,
    model_id: str | None,
    instructions: str,
    prompt: str,
    schema: type[T],
) -> T:
    """One model call that returns ``schema``. Tests replace this function."""
    from agno.agent import Agent

    from app.agent_runtime.factory import AgentFactoryService, _supported_kwargs
    from app.llms.service import assist_model_id

    model_id = await assist_model_id(session, context, model_id)
    factory = AgentFactoryService(session, context)
    model = await factory._build_model(
        SimpleNamespace(model_id=model_id, temperature=0.3)  # type: ignore[arg-type]
    )
    agent = Agent(
        **_supported_kwargs(
            Agent,
            {
                "model": model,
                "instructions": instructions,
                "output_schema": schema,
                "markdown": False,
                "telemetry": False,
            },
        )
    )
    result = await agent.arun(prompt)
    content = getattr(result, "content", None)
    if isinstance(content, schema):
        return content
    if isinstance(content, dict):
        return schema.model_validate(content)
    if isinstance(content, str):
        return schema.model_validate_json(content)
    raise ValueError("The model did not return a usable answer")


def _catalog_text(agents: list[dict[str, Any]], tools: list[dict[str, Any]]) -> str:
    def lines(rows: list[dict[str, Any]]) -> str:
        if not rows:
            return "(none)"
        return "\n".join(
            f"- id={row['id']} | {row['name']} | {(row.get('description') or '')[:200]}"
            for row in rows[:MAX_CATALOG_ITEMS]
        )

    return f"Agents:\n{lines(agents)}\n\nTools:\n{lines(tools)}"


async def generate_team(
    session: AsyncSession,
    context: TenantContext,
    *,
    prompt: str,
    model_id: str | None,
    agents: list[dict[str, Any]],
    tools: list[dict[str, Any]],
) -> GeneratedTeam:
    """Draft a team from a plain-English description, using only known ids."""
    from app.teams import assist

    draft = await assist.run_structured(
        session,
        context,
        model_id=model_id,
        instructions=GENERATE_INSTRUCTIONS,
        prompt=f"Description:\n{prompt}\n\nCatalog:\n{_catalog_text(agents, tools)}",
        schema=GeneratedTeam,
    )
    known_agents = {str(row["id"]) for row in agents}
    known_tools = {str(row["id"]) for row in tools}
    draft.member_agent_ids = list(
        dict.fromkeys(i for i in draft.member_agent_ids if i in known_agents)
    )
    draft.tool_ids = list(dict.fromkeys(i for i in draft.tool_ids if i in known_tools))
    if draft.mode == "lite":
        draft.member_agent_ids = []
    return draft


async def rephrase(
    session: AsyncSession,
    context: TenantContext,
    *,
    text: str,
    kind: RephraseKind,
    model_id: str | None,
    subject: RephraseSubject = "team",
) -> str:
    from app.teams import assist

    label = kind.replace("_", " ")
    result = await assist.run_structured(
        session,
        context,
        model_id=model_id,
        instructions=REPHRASE_INSTRUCTIONS,
        prompt=f"Text to rewrite (this is an AI {subject}'s {label}):\n\n{text}",
        schema=RephrasedText,
    )
    return result.text.strip()
