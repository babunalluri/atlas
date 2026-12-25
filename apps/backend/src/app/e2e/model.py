"""A scripted OpenAI-compatible model for end-to-end tests.

It answers ``/chat/completions`` and ``/embeddings`` the way OpenAI does, streamed
or not, so the real Agno model classes run unchanged. What it says is decided by:

1. answers a test queued with ``POST /e2e/model/answers`` (first in, first out).
   An answer with ``"when": TEXT`` is only given to a message containing TEXT, so
   tests running side by side don't take each other's answers;
2. otherwise a directive in the newest user message:
   - ``#tool NAME {json}`` calls tool NAME with those arguments, then reports
     what the tool returned;
   - ``#reply TEXT`` answers exactly TEXT;
   - ``#slow N`` (with either) streams the answer over N seconds (at most 30), or
     gives an unstreamed one after N seconds, so a run stays in progress long
     enough to cancel;
3. otherwise, when the caller asked for JSON matching a schema, the smallest
   value that fits the schema;
4. otherwise ``E2E model reply: <the user's message>``.

Embeddings are word hashes, so texts sharing words land near each other and
keyword-like retrieval works the same way every run.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import threading
import time
from collections import deque
from typing import Any

_lock = threading.Lock()
_queue: deque[dict[str, Any]] = deque()
_calls = 0

TOOL_DIRECTIVE = re.compile(r"#tool\s+([A-Za-z0-9_\-]+)\s*(\{.*\})?", re.S)
REPLY_DIRECTIVE = re.compile(r"#reply\s+(.+)", re.S)
SLOW_DIRECTIVE = re.compile(r"#slow\s+(\d+)")
MAX_SLOW_SECONDS = 30


def queue_answers(answers: list[dict[str, Any]]) -> None:
    """Queue answers: ``{"text": ...}`` or ``{"tool": name, "arguments": {...}}``."""
    with _lock:
        _queue.extend(answers)


def reset() -> None:
    global _calls
    with _lock:
        _queue.clear()
        _calls = 0


def _next_queued(user_text: str) -> dict[str, Any] | None:
    """The first queued answer meant for this message (an answer without ``when`` fits any)."""
    with _lock:
        for index, answer in enumerate(_queue):
            when = answer.get("when")
            if not when or str(when) in user_text:
                del _queue[index]
                return {key: value for key, value in answer.items() if key != "when"}
    return None


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and part.get("type") in {"text", "input_text"}:
                parts.append(str(part.get("text", "")))
        return "\n".join(parts)
    return ""


def _last_user_text(messages: list[dict[str, Any]]) -> str:
    for message in reversed(messages):
        if message.get("role") == "user":
            return _text_of(message.get("content"))
    return ""


def _tool_results_after_last_user(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for message in reversed(messages):
        role = message.get("role")
        if role == "user":
            break
        if role == "tool":
            results.append(message)
    return list(reversed(results))


def example_for_schema(schema: dict[str, Any], defs: dict[str, Any] | None = None) -> Any:
    """The smallest value that fits a JSON schema (enough for tests)."""
    defs = defs if defs is not None else schema.get("$defs") or schema.get("definitions") or {}
    if "$ref" in schema:
        name = str(schema["$ref"]).rsplit("/", 1)[-1]
        return example_for_schema(defs.get(name, {}), defs)
    for key in ("anyOf", "oneOf", "allOf"):
        if schema.get(key):
            options = [o for o in schema[key] if o.get("type") != "null"] or schema[key]
            return example_for_schema(options[0], defs)
    if "enum" in schema and schema["enum"]:
        return schema["enum"][0]
    if "const" in schema:
        return schema["const"]
    kind = schema.get("type")
    if isinstance(kind, list):
        kind = next((k for k in kind if k != "null"), "null")
    if kind == "object" or "properties" in schema:
        properties = schema.get("properties") or {}
        return {name: example_for_schema(sub, defs) for name, sub in properties.items()}
    if kind == "array":
        items = schema.get("items") or {"type": "string"}
        count = max(1, int(schema.get("minItems") or 1))
        return [example_for_schema(items, defs) for _ in range(count)]
    if kind == "integer":
        return int(schema.get("minimum") or 1)
    if kind == "number":
        return float(schema.get("minimum") or 1)
    if kind == "boolean":
        return True
    if kind == "null":
        return None
    minimum = int(schema.get("minLength") or 0)
    return "e2e".ljust(minimum, "e")


def _response_schema(body: dict[str, Any]) -> dict[str, Any] | None:
    response_format = body.get("response_format") or {}
    if response_format.get("type") == "json_schema":
        schema = (response_format.get("json_schema") or {}).get("schema")
        return schema if isinstance(schema, dict) else {}
    if response_format.get("type") == "json_object":
        return {}
    return None


def decide(body: dict[str, Any]) -> dict[str, Any]:
    """What the model answers: ``{"text": str}`` or ``{"tool": str, "arguments": dict}``."""
    global _calls
    with _lock:
        _calls += 1
        call_number = _calls
    messages = body.get("messages") or []
    tool_results = _tool_results_after_last_user(messages)
    user_text = _last_user_text(messages)
    queued = _next_queued(user_text)
    if queued is not None:
        return queued
    tool = TOOL_DIRECTIVE.search(user_text)
    if tool is not None:
        if tool_results:
            said = "; ".join(_text_of(r.get("content")) for r in tool_results)
            return {"text": f"Tool {tool.group(1)} said: {said}"}
        try:
            arguments = json.loads(tool.group(2) or "{}")
        except json.JSONDecodeError:
            arguments = {}
        return {"tool": tool.group(1), "arguments": arguments, "id": f"call_e2e_{call_number}"}
    reply = REPLY_DIRECTIVE.search(user_text)
    if reply is not None:
        return {"text": reply.group(1).strip()}
    schema = _response_schema(body)
    if schema is not None:
        return {"text": json.dumps(example_for_schema(schema) if schema else {"ok": True})}
    if tool_results:
        said = "; ".join(_text_of(r.get("content")) for r in tool_results)
        return {"text": f"Tool results: {said}"}
    return {"text": f"E2E model reply: {user_text.strip()[:500]}"}


def slow_seconds(body: dict[str, Any]) -> int:
    """How long a streamed answer should take (``#slow N`` in the newest user message)."""
    found = SLOW_DIRECTIVE.search(_last_user_text(body.get("messages") or []))
    return min(int(found.group(1)), MAX_SLOW_SECONDS) if found else 0


def _usage(body: dict[str, Any], text: str) -> dict[str, int]:
    prompt = sum(len(_text_of(m.get("content")).split()) for m in body.get("messages") or [])
    completion = max(1, len(text.split()))
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": prompt + completion,
    }


def chat_completion(body: dict[str, Any]) -> tuple[dict[str, Any] | None, bytes | None]:
    """Answer one chat completion: ``(json, None)``, or ``(None, sse_bytes)`` when streamed."""
    answer = decide(body)
    model = str(body.get("model") or "e2e-model")
    created = int(time.time())
    completion_id = f"chatcmpl-e2e-{created}"
    if "tool" in answer:
        call = {
            "id": answer.get("id") or "call_e2e",
            "type": "function",
            "function": {
                "name": answer["tool"],
                "arguments": json.dumps(answer.get("arguments") or {}),
            },
        }
        message: dict[str, Any] = {"role": "assistant", "content": None, "tool_calls": [call]}
        finish = "tool_calls"
        text = ""
    else:
        text = str(answer.get("text", ""))
        message = {"role": "assistant", "content": text}
        finish = "stop"
    usage = _usage(body, text or json.dumps(message.get("tool_calls")))
    if not body.get("stream"):
        return (
            {
                "id": completion_id,
                "object": "chat.completion",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "message": message, "finish_reason": finish}],
                "usage": usage,
            },
            None,
        )

    def chunk(delta: dict[str, Any], finish_reason: str | None = None) -> str:
        payload = {
            "id": completion_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
        }
        return f"data: {json.dumps(payload)}\n\n"

    events = [chunk({"role": "assistant", "content": ""})]
    if finish == "tool_calls":
        call = message["tool_calls"][0]
        events.append(chunk({"tool_calls": [{"index": 0, **call}]}))
    else:
        for piece in re.findall(r"\S+\s*", text) or [text]:
            events.append(chunk({"content": piece}))
    events.append(chunk({}, finish))
    if (body.get("stream_options") or {}).get("include_usage"):
        usage_chunk = {
            "id": completion_id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [],
            "usage": usage,
        }
        events.append(f"data: {json.dumps(usage_chunk)}\n\n")
    events.append("data: [DONE]\n\n")
    return None, "".join(events).encode()


def _vector(text: str, dimensions: int) -> list[float]:
    vector = [0.0] * dimensions
    for word in re.findall(r"[a-z0-9]+", text.lower()):
        digest = hashlib.sha256(word.encode()).digest()
        vector[int.from_bytes(digest[:4], "big") % dimensions] += 1.0
    norm = math.sqrt(sum(v * v for v in vector)) or 1.0
    if norm == 1.0 and not any(vector):
        vector[0] = 1.0
    return [v / norm for v in vector]


def embeddings(body: dict[str, Any], default_dimensions: int) -> dict[str, Any]:
    inputs = body.get("input")
    texts = inputs if isinstance(inputs, list) else [inputs]
    dimensions = int(body.get("dimensions") or default_dimensions)
    data = [
        {"object": "embedding", "index": i, "embedding": _vector(str(t), dimensions)}
        for i, t in enumerate(texts)
    ]
    tokens = sum(len(str(t).split()) for t in texts)
    return {
        "object": "list",
        "data": data,
        "model": body.get("model") or "e2e-embedding",
        "usage": {"prompt_tokens": tokens, "total_tokens": tokens},
    }
