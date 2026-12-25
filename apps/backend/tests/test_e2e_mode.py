"""E2E test mode: refused outside development, and its stand-ins keep the process offline."""

from __future__ import annotations

import json
import subprocess
import sys
import textwrap
from pathlib import Path

import httpx
import pytest

from app.core.settings import Settings
from app.e2e import model, standins

SRC = Path(__file__).resolve().parents[1] / "src"


@pytest.mark.parametrize("environment", ["production", "staging", "pilot", ""])
def test_e2e_mode_is_refused_outside_development(environment):
    with pytest.raises(ValueError, match="E2E_STANDINS"):
        Settings(
            ENVIRONMENT=environment,
            AUTH_DISABLED=False,
            E2E_STANDINS=True,
            SANDBOX_INTERNAL_TOKEN="not-the-default-token",  # noqa: S106
        )


def test_e2e_mode_is_allowed_in_development_and_test():
    assert Settings(ENVIRONMENT="development", E2E_STANDINS=True).e2e_standins
    assert Settings(ENVIRONMENT="test", E2E_STANDINS=True).e2e_standins


def test_e2e_routes_are_not_mounted_by_default():
    from app.main import app

    assert not any(getattr(r, "path", "").startswith("/e2e/") for r in app.routes)


def _chat(prompt: str, **extra):
    return {"model": "m", "messages": [{"role": "user", "content": prompt}], **extra}


def test_scripted_model_answers():
    model.reset()
    payload, _ = model.chat_completion(_chat("hi"))
    assert payload["choices"][0]["message"]["content"] == "E2E model reply: hi"
    payload, _ = model.chat_completion(_chat("#reply Done."))
    assert payload["choices"][0]["message"]["content"] == "Done."
    payload, _ = model.chat_completion(_chat('#tool find {"q": 1}'))
    call = payload["choices"][0]["message"]["tool_calls"][0]["function"]
    assert call == {"name": "find", "arguments": json.dumps({"q": 1})}
    model.queue_answers([{"text": "queued"}])
    payload, _ = model.chat_completion(_chat("hi"))
    assert payload["choices"][0]["message"]["content"] == "queued"
    _, stream = model.chat_completion(_chat("#reply a b", stream=True))
    assert stream is not None and stream.endswith(b"data: [DONE]\n\n")


def test_example_for_schema_fills_required_shapes():
    schema = {
        "type": "object",
        "properties": {
            "name": {"type": "string", "minLength": 5},
            "items": {"type": "array", "items": {"$ref": "#/$defs/Item"}},
            "maybe": {"anyOf": [{"type": "null"}, {"type": "integer"}]},
        },
        "$defs": {"Item": {"type": "object", "properties": {"ok": {"type": "boolean"}}}},
    }
    assert model.example_for_schema(schema) == {
        "name": "e2eee",
        "items": [{"ok": True}],
        "maybe": 1,
    }


def test_standins_record_without_secrets():
    standins.reset()
    request = httpx.Request(
        "POST",
        "https://api.telegram.org/bot123:SECRET/sendMessage",
        json={"chat_id": 1, "text": "hi"},
        headers={"authorization": "Bearer SECRET"},
    )
    response = standins.answer(request)
    assert response.status_code == 200
    [entry] = standins.outbox("telegram")
    assert "SECRET" not in json.dumps(entry)
    assert entry["authorization"] is True
    with pytest.raises(httpx.ConnectError):
        standins.answer(httpx.Request("GET", "https://www.example.org/"))
    assert standins.outbox("blocked")[0]["host"] == "www.example.org"


def test_network_guard_keeps_the_process_offline():
    """Run in a child process: the guard patches sockets for the whole process."""
    script = textwrap.dedent(
        """
        import socket, httpx
        from app.e2e import network
        network.install()
        try:
            socket.create_connection(("1.1.1.1", 443), timeout=2)
            print("socket: connected")
        except OSError as exc:
            print("socket:", type(exc).__name__)
        try:
            socket.getaddrinfo("www.example.org", 443)
            print("dns: resolved")
        except socket.gaierror:
            print("dns: refused")
        print("standin dns:", socket.getaddrinfo("api.telegram.org", 443)[0][4][0])
        response = httpx.post("https://api.telegram.org/botX/sendMessage", json={})
        print("httpx standin:", response.status_code)
        try:
            httpx.get("https://www.example.org/")
            print("httpx: reached")
        except httpx.ConnectError:
            print("httpx: refused")
        """
    )
    result = subprocess.run(  # noqa: S603 - our own interpreter and script
        [sys.executable, "-c", script],
        cwd=SRC,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    lines = result.stdout.strip().splitlines()
    assert lines == [
        "socket: ConnectionRefusedError",
        "dns: refused",
        f"standin dns: {standins.STANDIN_ADDRESS}",
        "httpx standin: 200",
        "httpx: refused",
    ]
