"""AI help for Python tools: draft a sandboxed tool's source from a description.

The model writes the same shape the sandbox runs: top-level ``async def``
functions that take ``ctx`` first, read options from ``ctx.settings`` and make
HTTPS calls only through ``ctx.http``. The draft is checked by the sandbox's
own validator before it is returned; nothing is saved until the admin saves
the tool, and saving validates it again.
"""

from __future__ import annotations

from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.tenancy.context import TenantContext
from app.tools.sandbox.validator import (
    DENIED_MODULES,
    SandboxValidationError,
    discover_capability_specs,
)

GENERATE_INSTRUCTIONS = f"""\
You write Python tools that AI agents call. The code runs in a locked-down
sandbox with no network or file access of its own.

Rules for source_code:
- Write one or more top-level `async def` functions. Each one is a tool the
  agent can call. The first parameter is always `ctx`; then typed keyword
  parameters (str, int, float, bool, list, dict) with defaults for optional ones.
- The first line of each function's docstring tells the agent what it does.
- Read options and secrets from `ctx.settings`, e.g.
  `base = str(ctx.settings.get("base_url", "")).rstrip("/")`. Never hard-code
  URLs that belong in settings, tokens or passwords.
- The org's Secrets & Variables arrive in `ctx.settings` too, by name, e.g.
  `token = ctx.settings.get("SLACK_TOKEN", "")`. Write each name literally in the
  code: a tool receives only the values whose names appear in it.
- Make HTTPS calls only with `await ctx.http.get(url, params=..., headers=...)`,
  `await ctx.http.post(url, json=..., headers=...)`, `ctx.http.put`, `ctx.http.delete`.
  They return the parsed response body.
- Return JSON-friendly values (dict, list, str, numbers). For an expected
  failure return a short error string; raise only for unexpected problems.
- Names starting with `_` are private helpers, not tools.
- Do not import: {", ".join(sorted(DENIED_MODULES))}. Do not use eval, exec,
  open, getattr, setattr, globals or __import__. The standard library's json,
  re, datetime, math and typing are fine.

Also give:
- name: a short title, e.g. "Order Lookup".
- description: one or two sentences, at least 10 characters.
- category: one or two words for grouping; reuse an existing category if one fits.
- settings: the ctx.settings keys the code reads, each with a safe example
  value (never a real secret; use "" for secrets).
"""


class GeneratedPythonTool(BaseModel):
    name: str = Field(max_length=255)
    description: str = Field(default="", max_length=4000)
    category: str = Field(default="", max_length=100)
    source_code: str = Field(max_length=80_000)
    settings: dict[str, str | int | float | bool] = Field(default_factory=dict)


class GeneratedToolCheck(BaseModel):
    functions: list[str]
    problem: str | None = None


def check_source(source: str) -> GeneratedToolCheck:
    """What the sandbox validator makes of the draft."""
    try:
        specs = discover_capability_specs(source)
    except SandboxValidationError as exc:
        return GeneratedToolCheck(functions=[], problem=str(exc))
    names = sorted(str(spec["name"]) for spec in specs)
    if not names:
        return GeneratedToolCheck(
            functions=[], problem="The code has no tool functions (top-level async def)."
        )
    return GeneratedToolCheck(functions=names)


async def generate_python_tool(
    session: AsyncSession,
    context: TenantContext,
    *,
    prompt: str,
    model_id: str | None,
    categories: list[str],
) -> GeneratedPythonTool:
    from app.teams import assist as team_assist

    existing = ", ".join(categories) if categories else "(none)"
    return await team_assist.run_structured(
        session,
        context,
        model_id=model_id,
        instructions=GENERATE_INSTRUCTIONS,
        prompt=f"Description:\n{prompt}\n\nExisting categories: {existing}",
        schema=GeneratedPythonTool,
    )
