"""Names, field types and record checks for Storages."""

from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Any

from app.storages.language import KEY, MAX_DEPTH, NAME, Path, QueryError

STORAGE_NAME = re.compile(r"[a-z][a-z0-9_-]{1,62}")
MAX_RECORD_BYTES = 1024 * 1024
MAX_FIELDS = 100
MAX_INDEXES = 20
MAX_INDEX_FIELDS = 5
# What a record costs against the quota on top of its JSON text (key, ids, times).
RECORD_OVERHEAD = 96


def check_table_name(name: str) -> str:
    if not NAME.fullmatch(name or ""):
        raise QueryError("Table names are 1–63 letters, numbers or _, starting with a letter or _.")
    return name


def check_key(key: str) -> str:
    if not KEY.fullmatch(key or ""):
        raise QueryError("Record ids are 1–128 letters, numbers, - or _.")
    return key


def check_path(path: str | Path) -> Path:
    parts = tuple(path.split(".")) if isinstance(path, str) else path
    if not parts or not all(NAME.fullmatch(part) for part in parts) or len(parts) > 8:
        raise QueryError("Field names are letters, numbers or _, joined with dots (address.city).")
    if parts[0] == "id":
        raise QueryError("id is the record id; it can't be defined as a field.")
    return parts


def dotted(path: Path) -> str:
    return ".".join(path)


def size_of(data: dict[str, Any]) -> int:
    return len(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()) + (
        RECORD_OVERHEAD
    )


def depth_of(value: Any, depth: int = 0) -> int:
    if depth > MAX_DEPTH:
        return depth
    if isinstance(value, dict):
        return max([depth_of(item, depth + 1) for item in value.values()] or [depth + 1])
    if isinstance(value, list):
        return max([depth_of(item, depth + 1) for item in value] or [depth + 1])
    return depth


def plain_json(data: Any) -> Any:
    """The record as plain JSON (no NaN, no non-string keys), or a QueryError."""
    try:
        return json.loads(json.dumps(data, allow_nan=False))
    except (TypeError, ValueError) as exc:
        raise QueryError("Records must be plain JSON (no NaN or Infinity).") from exc


# ---- paths ------------------------------------------------------------------------------------

MISSING = object()


def get_path(data: Any, path: Path) -> Any:
    current = data
    for part in path:
        if not isinstance(current, dict) or part not in current:
            return MISSING
        current = current[part]
    return current


def set_path(data: dict[str, Any], path: Path, value: Any) -> None:
    current = data
    for part in path[:-1]:
        nxt = current.get(part)
        if not isinstance(nxt, dict):
            nxt = {}
            current[part] = nxt
        current = nxt
    current[path[-1]] = value


def delete_path(data: dict[str, Any], path: Path) -> None:
    current: Any = data
    for part in path[:-1]:
        if not isinstance(current, dict) or part not in current:
            return
        current = current[part]
    if isinstance(current, dict):
        current.pop(path[-1], None)


def merge(base: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    """Deep merge; a None value removes the field."""
    out = dict(base)
    for key, value in patch.items():
        if value is None:
            out.pop(key, None)
        elif isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = merge(out[key], value)
        else:
            out[key] = value
    return out


# ---- types ------------------------------------------------------------------------------------


def check_type_name(type_name: str) -> str:
    from app.storages.language import Parser

    parser = Parser(type_name)
    parsed = parser.type_name()
    if parser.tok.kind != "end":
        raise QueryError(f"Unknown type {type_name}.")
    return parsed


def optional(type_name: str) -> bool:
    return type_name == "any" or type_name.startswith("option<")


def matches(value: Any, type_name: str) -> bool:
    if type_name.startswith("option<"):
        return value is None or matches(value, type_name[7:-1])
    if type_name.startswith("array<"):
        return isinstance(value, list) and all(matches(item, type_name[6:-1]) for item in value)
    if type_name == "any":
        return True
    if type_name == "string":
        return isinstance(value, str)
    if type_name == "bool":
        return isinstance(value, bool)
    if type_name == "int":
        return isinstance(value, int) and not isinstance(value, bool)
    if type_name in {"number", "float"}:
        return isinstance(value, int | float) and not isinstance(value, bool)
    if type_name == "object":
        return isinstance(value, dict)
    if type_name == "array":
        return isinstance(value, list)
    if type_name == "datetime":
        if not isinstance(value, str):
            return False
        try:
            datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return False
        return True
    return False


def describe(type_name: str) -> str:
    if type_name.startswith("option<"):
        return describe(type_name[7:-1]) + " (or left out)"
    if type_name.startswith("array<"):
        return f"a list of {describe(type_name[6:-1])}"
    return {
        "string": "text",
        "int": "a whole number",
        "number": "a number",
        "float": "a number",
        "bool": "true or false",
        "datetime": "a date and time (ISO 8601)",
        "object": "an object",
        "array": "a list",
    }.get(type_name, type_name)


# ---- records against a table ----------------------------------------------------------------


def apply_schema(
    data: dict[str, Any], *, mode: str, fields: list[dict[str, Any]], table: str
) -> dict[str, Any]:
    """Fill defaults and check the record against the table's fields.

    Defined fields are checked in every table; a schemafull table also refuses
    fields it doesn't define (values inside an object, array or any field are free).
    """
    data = plain_json(data)
    if not isinstance(data, dict):
        raise QueryError("A record must be an object.")
    if depth_of(data) > MAX_DEPTH:
        raise QueryError(f"Records nest at most {MAX_DEPTH} levels deep.")
    defined = {tuple(str(item["name"]).split(".")): item for item in fields}
    for path in sorted(defined, key=len):
        spec = defined[path]
        type_name = str(spec.get("type") or "any")
        value = get_path(data, path)
        if (value is MISSING or value is None) and "default" in spec:
            set_path(data, path, spec["default"])
            value = spec["default"]
        if value is MISSING:
            parent = get_path(data, path[:-1]) if len(path) > 1 else data
            if not optional(type_name) and parent is not MISSING:
                raise QueryError(f"{table}.{dotted(path)} is required ({describe(type_name)}).")
            continue
        if not matches(value, type_name):
            raise QueryError(f"{table}.{dotted(path)} must be {describe(type_name)}.")
    if mode == "schemafull":
        _refuse_unknown(data, (), defined, table)
    return data


def _refuse_unknown(
    value: dict[str, Any], prefix: Path, defined: dict[Path, dict[str, Any]], table: str
) -> None:
    for key, item in value.items():
        path = (*prefix, key)
        deeper = any(len(other) > len(path) and other[: len(path)] == path for other in defined)
        if path in defined:
            if deeper and isinstance(item, dict):
                _refuse_unknown(item, path, defined, table)
            continue
        if deeper and isinstance(item, dict):
            _refuse_unknown(item, path, defined, table)
            continue
        raise QueryError(
            f"{table} is schemafull and has no field {dotted(path)} (define it first)."
        )


def apply_sets(data: dict[str, Any], sets: list[Any]) -> dict[str, Any]:
    """SET field = value, field += value, field -= value."""
    out = json.loads(json.dumps(data))
    for assign in sets:
        check_path(assign.path)
        current = get_path(out, assign.path)
        if assign.op == "=":
            if assign.value is None:
                delete_path(out, assign.path)
            else:
                set_path(out, assign.path, assign.value)
            continue
        adding = assign.op == "+="
        name = dotted(assign.path)
        if current is MISSING or current is None:
            if isinstance(assign.value, int | float) and not isinstance(assign.value, bool):
                set_path(out, assign.path, assign.value if adding else -assign.value)
            elif adding:
                set_path(
                    out,
                    assign.path,
                    list(assign.value) if isinstance(assign.value, list) else [assign.value],
                )
            continue
        if isinstance(current, list):
            items = assign.value if isinstance(assign.value, list) else [assign.value]
            if adding:
                set_path(out, assign.path, [*current, *items])
            else:
                set_path(out, assign.path, [item for item in current if item not in items])
        elif (
            isinstance(current, int | float)
            and not isinstance(current, bool)
            and isinstance(assign.value, int | float)
            and not isinstance(assign.value, bool)
        ):
            set_path(out, assign.path, current + assign.value if adding else current - assign.value)
        elif isinstance(current, str) and isinstance(assign.value, str) and adding:
            set_path(out, assign.path, current + assign.value)
        else:
            raise QueryError(f"{assign.op} doesn't work on {name} (it isn't a number or a list).")
    return out
