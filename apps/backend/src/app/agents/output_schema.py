"""An agent's output schema (JSON Schema, as saved) as a Pydantic model.

Agno hands a *dict* output schema to the provider untouched, as that provider's
own response-format object ({"type": "json_schema", "json_schema": ...} for
OpenAI, {"type": "json_schema", "schema": ...} for Anthropic, nothing at all for
Gemini). A saved JSON Schema is none of those, so it must not go through as a
dict. Given a Pydantic model, Agno builds the right format for every provider and
parses the reply back.

The common JSON Schema keywords are kept: object/properties/required, the scalar
types, arrays with items, enum and const, nullable (``["x", "null"]`` or
``anyOf`` with null), nested objects, ``$defs``/``$ref`` and descriptions.
Anything else is accepted as any JSON value.
"""

from __future__ import annotations

import re
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, create_model

_SCALARS: dict[str, Any] = {
    "string": str,
    "integer": int,
    "number": float,
    "boolean": bool,
}
_MAX_DEPTH = 12


def output_model(schema: dict[str, Any], name: str = "AgentOutput") -> type[BaseModel]:
    """The Pydantic model for a saved ``"type": "object"`` output schema."""
    defs = schema.get("$defs") or schema.get("definitions") or {}
    model = _object_model(schema, _model_name(schema.get("title"), name), defs, 0)
    return model


def _model_name(title: Any, fallback: str) -> str:
    cleaned = re.sub(r"[^0-9A-Za-z_]", "", str(title or "").title().replace(" ", ""))
    return cleaned if cleaned and cleaned[0].isalpha() else fallback


def _object_model(
    schema: dict[str, Any], name: str, defs: dict[str, Any], depth: int
) -> type[BaseModel]:
    properties = schema.get("properties") or {}
    required = set(schema.get("required") or [])
    fields: dict[str, Any] = {}
    for key, sub in properties.items():
        if not isinstance(sub, dict):
            sub = {}
        annotation = _annotation(sub, f"{name}{_model_name(key, 'Field')}", defs, depth + 1)
        description = sub.get("description")
        if key in required:
            fields[key] = (annotation, Field(..., description=description))
        else:
            fields[key] = (_nullable(annotation), Field(default=None, description=description))
    extra: Literal["forbid", "ignore"] = (
        "forbid" if schema.get("additionalProperties") is False else "ignore"
    )
    return create_model(
        name,
        __config__=ConfigDict(extra=extra),
        __doc__=schema.get("description"),
        **fields,
    )


def _nullable(annotation: Any) -> Any:
    return Optional[annotation]  # noqa: UP045 (built at run time from a value)


def _annotation(schema: dict[str, Any], name: str, defs: dict[str, Any], depth: int) -> Any:
    if depth > _MAX_DEPTH:
        return Any
    if "$ref" in schema:
        target = defs.get(str(schema["$ref"]).rsplit("/", 1)[-1])
        return _annotation(target, name, defs, depth + 1) if isinstance(target, dict) else Any
    if "const" in schema:
        return Literal[schema["const"]]
    if schema.get("enum"):
        return Literal[tuple(schema["enum"])]
    for key in ("anyOf", "oneOf"):
        options = schema.get(key)
        if isinstance(options, list) and options:
            kinds = [o for o in options if isinstance(o, dict) and o.get("type") != "null"]
            nullable = len(kinds) < len(options)
            inner = _annotation(kinds[0], name, defs, depth + 1) if len(kinds) == 1 else Any
            return _nullable(inner) if nullable else inner
    kind = schema.get("type")
    if isinstance(kind, list):
        kinds = [k for k in kind if k != "null"]
        inner = Any
        if len(kinds) == 1:
            inner = _annotation({**schema, "type": kinds[0]}, name, defs, depth)
        return _nullable(inner) if "null" in kind else inner
    if kind in _SCALARS:
        return _SCALARS[kind]
    if kind == "array":
        items = schema.get("items")
        item = Any
        if isinstance(items, dict):
            item = _annotation(items, f"{name}Item", defs, depth + 1)
        return list[item]  # type: ignore[valid-type]
    if kind == "object" or "properties" in schema:
        if not schema.get("properties"):
            return dict[str, Any]
        return _object_model(schema, name, defs, depth)
    return Any
