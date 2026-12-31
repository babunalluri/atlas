"""AI Agent Generator: draft an agent from a plain-English description.

Uses the workspace's own model credentials through the same one-call helper as
the team generator. Tool ids the model proposes are kept only if they belong
to this workspace; nothing is saved until the admin creates the agent.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.tenancy.context import TenantContext

MAX_CATALOG_ITEMS = 200

GENERATE_INSTRUCTIONS = """\
You design single AI agents for a business workspace. From the user's
description, propose one agent.

- name: short and specific, e.g. "Invoice Collector".
- description: one or two sentences on what it does.
- category: one short word or two for grouping, e.g. "Analyst" or "Support".
  Reuse an existing category when one fits.
- instructions: clear, numbered guidance the agent follows, in English unless
  the description is in another language.
- goal: the outcome the agent works towards, in one sentence.
- expected_output: what a good reply looks like.
- tool_ids: choose ONLY ids from the tool catalog given. Leave it empty when
  nothing fits.
"""


class GeneratedAgent(BaseModel):
    name: str = Field(max_length=255)
    description: str = Field(default="", max_length=2000)
    category: str = Field(default="", max_length=100)
    instructions: str = Field(max_length=20_000)
    goal: str = Field(default="", max_length=4000)
    expected_output: str = Field(default="", max_length=8000)
    tool_ids: list[str] = Field(default_factory=list)


def _catalog_text(tools: list[dict[str, Any]], categories: list[str]) -> str:
    rows = "\n".join(
        f"- id={row['id']} | {row['name']} | {(row.get('description') or '')[:200]}"
        for row in tools[:MAX_CATALOG_ITEMS]
    )
    return (
        f"Tools:\n{rows or '(none)'}\n\n"
        f"Existing categories: {', '.join(categories) if categories else '(none)'}"
    )


async def generate_agent(
    session: AsyncSession,
    context: TenantContext,
    *,
    prompt: str,
    model_id: str | None,
    tools: list[dict[str, Any]],
    categories: list[str],
) -> GeneratedAgent:
    from app.teams import assist as team_assist

    draft = await team_assist.run_structured(
        session,
        context,
        model_id=model_id,
        instructions=GENERATE_INSTRUCTIONS,
        prompt=f"Description:\n{prompt}\n\nCatalog:\n{_catalog_text(tools, categories)}",
        schema=GeneratedAgent,
    )
    known = {str(row["id"]) for row in tools}
    draft.tool_ids = list(dict.fromkeys(i for i in draft.tool_ids if i in known))
    return draft
