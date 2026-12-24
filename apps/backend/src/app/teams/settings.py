"""Task settings carried on each team version.

Command calls these "tasks"; in Atlas they are settings on a team. They are
stored as JSON on ``TeamVersion.settings`` so every version keeps its own.
"""

from __future__ import annotations

import logging
import uuid
from typing import Any, Literal

from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

from app.core.timezones import normalize_timezone

logger = logging.getLogger(__name__)

TEAM_MODES = ("route", "coordinate", "lite")
TeamMode = Literal["route", "coordinate", "lite"]

PLAN_TOOL_NAME = "submit_plan"


class SuggestiveAction(BaseModel):
    """A prompt shortcut shown to people who open the team."""

    label: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=300)
    prompt: str = Field(min_length=1, max_length=4000)
    active: bool = True


class TeamSettings(BaseModel):
    expected_output: str = Field(default="", max_length=8000)
    success_criteria: str = Field(default="", max_length=4000)
    planning: bool = False
    requires_approval: bool = False
    time_context: bool = True
    timezone: str = "UTC"
    tool_call_limit: int | None = Field(default=None, ge=1, le=200)
    debug: bool = False
    hidden: bool = False
    include_tool_results: bool = True
    suggestive_actions: list[SuggestiveAction] = Field(default_factory=list, max_length=20)
    # Knowledge bases the team searches for every run (its members keep their own).
    knowledge_base_ids: list[uuid.UUID] = Field(default_factory=list, max_length=10)
    # Learn an impression of each person and use it in their later runs (app.impressions).
    impressions: bool = False
    # Storage tools (app.storages): on/off, every storage in the workspace or only
    # storage_ids, and whether the team may write. Python tools have their own access.
    storage: bool = False
    storage_scope: Literal["all", "selected"] = "all"
    storage_ids: list[uuid.UUID] = Field(default_factory=list, max_length=10)
    storage_write: bool = False
    # Memory (app.memory): learn facts from conversations into a memory group, and
    # recall the closest ones while running. No group chosen means the default one.
    memory_learning: bool = False
    memory_retrieval: bool = False
    memory_group_id: uuid.UUID | None = None

    @field_validator("timezone")
    @classmethod
    def valid_timezone(cls, value: str) -> str:
        return normalize_timezone(value)

    @model_validator(mode="after")
    def approval_needs_planning(self) -> TeamSettings:
        # The plan is what gets approved, so approval without planning is off.
        if not self.planning:
            self.requires_approval = False
        return self

    @model_validator(mode="after")
    def group_only_while_memory_is_on(self) -> TeamSettings:
        # A group is in use only while a memory switch is on (see AgentSettings).
        if not (self.memory_learning or self.memory_retrieval):
            self.memory_group_id = None
        return self


def parse_settings(raw: dict[str, Any] | None) -> TeamSettings:
    """Settings for a stored version; bad or missing values fall back to defaults."""
    try:
        return TeamSettings.model_validate(raw or {})
    except ValidationError:
        logger.warning("Ignoring invalid team settings", exc_info=True)
        return TeamSettings()


def stored_settings(settings: TeamSettings | dict[str, Any] | None) -> dict[str, Any]:
    if settings is None:
        return TeamSettings().model_dump(mode="json")
    if isinstance(settings, dict):
        settings = TeamSettings.model_validate(settings)
    return settings.model_dump(mode="json")


def runtime_kwargs(settings: TeamSettings) -> dict[str, Any]:
    """Agno Team/Agent keyword arguments these settings turn into."""
    values: dict[str, Any] = {
        "add_datetime_to_context": settings.time_context,
        "debug_mode": settings.debug,
    }
    if settings.time_context:
        values["timezone_identifier"] = settings.timezone
    if settings.expected_output.strip():
        values["expected_output"] = settings.expected_output.strip()
    if settings.success_criteria.strip():
        values["additional_context"] = (
            "Success criteria (check your answer against these before replying):\n"
            + settings.success_criteria.strip()
        )
    if settings.tool_call_limit is not None:
        values["tool_call_limit"] = settings.tool_call_limit
    return values


def planning_instructions(instructions: str, settings: TeamSettings) -> str:
    if not settings.planning:
        return instructions
    step = (
        "Before doing any other work, write a short numbered plan and call "
        f"`{PLAN_TOOL_NAME}` with it."
    )
    if settings.requires_approval:
        step += " Wait for the plan to be approved; if it is rejected, stop and say so."
    step += " Then carry out the plan."
    return f"{instructions.rstrip()}\n\n## Planning\n{step}"


def plan_tool(settings: TeamSettings) -> Any | None:
    """The tool a planning team calls with its plan; needs approval if asked."""
    if not settings.planning:
        return None

    def submit_plan(plan: str) -> str:
        """Record the plan for this request before carrying it out.

        Args:
            plan: The numbered steps you will take.
        """
        return "Plan accepted. Carry it out now."

    if settings.requires_approval:
        # A Function that pauses the run until someone approves the plan,
        # through the same approval queue as any other confirmed tool.
        from agno.tools.decorator import tool

        return tool(name=PLAN_TOOL_NAME, requires_confirmation=True)(submit_plan)
    return submit_plan
