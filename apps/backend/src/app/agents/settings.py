"""Settings carried on each agent version.

Command's agent form has a goal, expected output, tool call limit, output
schema and a learning switch. They are stored as JSON on
``AgentVersion.settings`` so every version keeps its own.
"""

from __future__ import annotations

import json
import logging
import uuid
from typing import Any, Literal

from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

logger = logging.getLogger(__name__)

DEFAULT_TOOL_CALL_LIMIT = 25
MAX_TOOL_CALL_LIMIT = 50
MAX_OUTPUT_SCHEMA_BYTES = 32 * 1024


class AgentSettings(BaseModel):
    goal: str = Field(default="", max_length=4000)
    expected_output: str = Field(default="", max_length=8000)
    tool_call_limit: int = Field(default=DEFAULT_TOOL_CALL_LIMIT, ge=1, le=MAX_TOOL_CALL_LIMIT)
    # A JSON Schema the reply must follow, or None for free text.
    output_schema: dict[str, Any] | None = None
    # Let the agent keep learnings about each user between runs.
    learning: bool = False
    # Learn an impression of each person and use it in their later runs (app.impressions).
    impressions: bool = False
    # Storage tools (app.storages): on/off, every storage in the workspace or only
    # storage_ids, and whether the agent may write. Python tools have their own access.
    storage: bool = False
    storage_scope: Literal["all", "selected"] = "all"
    storage_ids: list[uuid.UUID] = Field(default_factory=list, max_length=10)
    storage_write: bool = False
    # Memory (app.memory): learn facts from conversations into a memory group, and
    # recall the closest ones while running. No group chosen means the default one.
    memory_learning: bool = False
    memory_retrieval: bool = False
    memory_group_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def group_only_while_memory_is_on(self) -> AgentSettings:
        # A group is in use only while a memory switch is on, so with both off the choice
        # is dropped: otherwise deleting that group would leave a link that blocks saving.
        if not (self.memory_learning or self.memory_retrieval):
            self.memory_group_id = None
        return self

    @field_validator("output_schema")
    @classmethod
    def valid_schema(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        if not value:
            return None
        if len(json.dumps(value).encode("utf-8")) > MAX_OUTPUT_SCHEMA_BYTES:
            raise ValueError("Output schema is too large (32 KB at most)")
        if value.get("type") != "object":
            raise ValueError('Output schema must describe an object ("type": "object")')
        from jsonschema import Draft202012Validator
        from jsonschema.exceptions import SchemaError

        try:
            Draft202012Validator.check_schema(value)
        except SchemaError as exc:
            raise ValueError(f"Output schema is not valid JSON Schema: {exc.message}") from exc
        return value


def parse_settings(raw: dict[str, Any] | None) -> AgentSettings:
    """Settings for a stored version; bad or missing values fall back to defaults."""
    try:
        return AgentSettings.model_validate(raw or {})
    except ValidationError:
        logger.warning("Ignoring invalid agent settings", exc_info=True)
        return AgentSettings()


def stored_settings(settings: AgentSettings | dict[str, Any] | None) -> dict[str, Any]:
    if settings is None:
        return AgentSettings().model_dump(mode="json")
    if isinstance(settings, dict):
        settings = AgentSettings.model_validate(settings)
    return settings.model_dump(mode="json")


def runtime_kwargs(settings: AgentSettings) -> dict[str, Any]:
    """Agno Agent keyword arguments these settings turn into."""
    values: dict[str, Any] = {"tool_call_limit": settings.tool_call_limit}
    if settings.goal.strip():
        values["additional_context"] = f"Your goal: {settings.goal.strip()}"
    if settings.expected_output.strip():
        values["expected_output"] = settings.expected_output.strip()
    if settings.output_schema:
        # As a model, so Agno asks each provider for it in that provider's way.
        from app.agents.output_schema import output_model

        values["output_schema"] = output_model(settings.output_schema)
    if settings.learning:
        values["learning"] = True
        values["add_learnings_to_context"] = True
    return values
