"""E2E test mode: refused outside development, and its stand-ins keep the process offline."""

from __future__ import annotations

import json
import os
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


def test_queued_answers_with_when_wait_for_their_message():
    model.reset()
    model.queue_answers([{"text": "for B", "when": "[b]"}, {"text": "for A", "when": "[a]"}])
    reply = lambda text: model.chat_completion(_chat(text))[0]["choices"][0]["message"]["content"]  # noqa: E731
    assert reply("hello [a]") == "for A"
    assert reply("hello") == "E2E model reply: hello"
    assert reply("[b] hello") == "for B"
    assert reply("[b] again") == "E2E model reply: [b] again"
    model.queue_answers([{"text": "anyone"}])
    assert reply("[z]") == "anyone"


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
        import json, urllib.error, urllib.request
        with urllib.request.urlopen("https://www.googleapis.com/oauth2/v3/certs") as r:
            print("urlopen standin:", r.status, len(json.load(r)["keys"]))
        try:
            urllib.request.urlopen("https://www.example.org/")
            print("urlopen: reached")
        except (urllib.error.URLError, OSError):
            print("urlopen: refused")
        # Token counting needs no download (tiktoken would fetch its encodings).
        from agno.utils.tokens import count_text_tokens
        print("tokens:", count_text_tokens("x" * 40, "gpt-4o"))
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
        "urlopen standin: 200 1",
        "urlopen: refused",
        "tokens: 10",
    ]


def test_requests_github_sites_and_the_embeddings_switch():
    """In a child process: requests reaches the stand-ins (GitHub through PyGithub), a
    test's own site serves only its pages, and a marked workspace has no embeddings."""
    script = textwrap.dedent(
        """
        import asyncio, base64, types, uuid
        import requests
        from app.e2e import network, standins
        network.install()
        standins.set_fixtures({
            "github": {"acme/docs": {"files": {"main:docs/a.md": "# A", "v2:docs/a.md": "# A2"}},
                       "acme/secret": {"token": "ghp_ok", "files": {"main:x.md": "x"}}},
            "site_hosts": {"own.e2e.example": {
                "/": {"body": "<p>own</p>"},
                "/f.pdf": {"body_base64": base64.b64encode(b"%PDF-1").decode(),
                           "content_type": "application/pdf"},
                "/gone": {"status": 410, "body": "gone"}}},
        })
        from github import Github
        docs = Github().get_repo("acme/docs")
        print("file:", docs.get_contents("docs/a.md", ref="v2").decoded_content.decode())
        print("dir:", [c.path for c in docs.get_contents("docs")])
        try:
            Github().get_repo("acme/secret")
            print("private: read")
        except Exception as exc:
            print("private:", type(exc).__name__)
        print("token:", Github(login_or_token="ghp_ok").get_repo("acme/secret").full_name)
        try:
            requests.get("https://www.example.org/", timeout=5)
            print("requests: reached")
        except requests.exceptions.ConnectionError:
            print("requests: refused")
        import httpx
        own = lambda path: httpx.get(f"https://own.e2e.example{path}")
        print("own:", own("/").text, own("/f.pdf").content, own("/gone").status_code,
              own("/guide").status_code, own("/robots.txt").status_code)
        from app.knowledge import indexing
        from app.training import service
        tenant = uuid.uuid4()
        context = types.SimpleNamespace(tenant_id=tenant)
        class NoCredentials:
            async def get_for_provider(self, provider):
                return None
        import app.db.repositories as repositories
        repositories.CredentialRepository = lambda session, context: NoCredentials()
        indexing.CredentialRepository = repositories.CredentialRepository
        async def check():
            before = (await indexing.embedder_for(None, context)).available
            standins.set_fixtures({"embeddings_off": {str(tenant): True}})
            after = [(await m.embedder_for(None, context)).available for m in (indexing, service)]
            return before, after
        print("embeddings:", asyncio.run(check()))
        """
    )
    result = subprocess.run(  # noqa: S603 - our own interpreter and script
        [sys.executable, "-c", script],
        cwd=SRC,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
        env={**os.environ, "OPENAI_API_KEY": "sk-test"},
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip().splitlines() == [
        "file: # A2",
        "dir: ['docs/a.md']",
        "private: UnknownObjectException",
        "token: acme/secret",
        "requests: refused",
        "own: <p>own</p> b'%PDF-1' 410 404 200",
        "embeddings: (True, [False, False])",
    ]
    outbox = standins.outbox("github")
    assert outbox == []  # the child process kept its own outbox


def _pkce() -> tuple[str, str]:
    import base64
    import hashlib

    verifier = "v" * 64
    digest = hashlib.sha256(verifier.encode()).digest()
    return verifier, base64.urlsafe_b64encode(digest).decode().rstrip("=")


def _exchange(code: str, verifier: str, **overrides: str) -> httpx.Response:
    from urllib.parse import urlencode

    form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": "http://localhost:7810/auth/oidc/callback",
        "client_id": "client-1",
        "client_secret": "secret-1",
        "code_verifier": verifier,
        **overrides,
    }
    request = httpx.Request(
        "POST",
        "https://oauth2.googleapis.com/token",
        content=urlencode(form).encode(),
        headers={"content-type": "application/x-www-form-urlencoded"},
    )
    return standins.answer(request)


def _authorize_url(challenge: str, *, host: str = "accounts.google.com") -> str:
    from urllib.parse import urlencode

    query = urlencode(
        {
            "client_id": "client-1",
            "redirect_uri": "http://localhost:7810/auth/oidc/callback",
            "state": "s-1",
            "nonce": "n-1",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    return f"https://{host}/o/oauth2/v2/auth?{query}"


def test_standin_provider_runs_the_code_flow_and_checks_it():
    from urllib.parse import parse_qs, urlsplit

    import jwt

    from app.e2e import idp

    standins.reset()
    verifier, challenge = _pkce()
    back = idp.authorize(_authorize_url(challenge), {"email": "a@acme.example.com"})
    params = {k: v[0] for k, v in parse_qs(urlsplit(back).query).items()}
    assert back.startswith("http://localhost:7810/auth/oidc/callback?")
    assert params["state"] == "s-1"

    # A wrong PKCE verifier is refused, and the code is spent either way.
    assert _exchange(params["code"], "w" * 64).status_code == 400
    assert _exchange(params["code"], verifier).status_code == 400

    back = idp.authorize(_authorize_url(challenge), {"email": "a@acme.example.com"})
    code = parse_qs(urlsplit(back).query)["code"][0]
    assert _exchange(code, verifier, client_id="someone-else").status_code == 400
    back = idp.authorize(_authorize_url(challenge), {"email": "a@acme.example.com"})
    code = parse_qs(urlsplit(back).query)["code"][0]
    answer = _exchange(code, verifier)
    assert answer.status_code == 200
    token = answer.json()["id_token"]
    key = jwt.PyJWKSet.from_dict(idp.jwks())["e2e-idp-key"].key
    claims = jwt.decode(token, key, algorithms=["RS256"], audience="client-1")
    assert claims["iss"] == "https://accounts.google.com"
    assert claims["nonce"] == "n-1"
    assert claims["email"] == "a@acme.example.com"
    assert claims["email_verified"] is True
    # Spent: the same code is refused the second time.
    assert _exchange(code, verifier).status_code == 400
    # The outbox keeps the call, without the code, verifier or client secret.
    recorded = json.dumps(standins.outbox("idp"))
    assert "secret-1" not in recorded and verifier not in recorded and code not in recorded

    denied = idp.authorize(_authorize_url(challenge), None, deny=True)
    assert parse_qs(urlsplit(denied).query) == {"error": ["access_denied"], "state": ["s-1"]}
    with pytest.raises(ValueError):
        idp.authorize(_authorize_url(challenge, host="evil.example"), {"email": "x"})


@pytest.mark.asyncio
async def test_restore_refuses_accounts_the_seed_did_not_make():
    from fastapi import HTTPException

    from app.e2e import api

    with pytest.raises(HTTPException) as caught:
        await api.restore_account(api.Restore(email="someone@example.com"))
    assert caught.value.status_code == 404


@pytest.mark.asyncio
async def test_slow_directive_streams_the_answer_over_time():
    import time

    model.reset()
    message = {"role": "user", "content": "#slow 1 #reply one two three"}
    body = {"model": "m", "stream": True, "messages": [message]}
    request = httpx.Request("POST", "https://api.openai.com/v1/chat/completions", json=body)
    response = standins.answer(request)
    started = time.monotonic()
    chunks = [chunk async for chunk in response.aiter_raw()]
    took = time.monotonic() - started
    assert 0.8 <= took < 5
    text = b"".join(chunks).decode()
    assert '"content": "one "' in text and text.endswith("data: [DONE]\n\n")
    assert model.slow_seconds({"messages": [{"role": "user", "content": "#slow 999"}]}) == 30
    assert model.slow_seconds({"messages": [{"role": "user", "content": "plain"}]}) == 0


@pytest.mark.asyncio
async def test_connected_app_standins_run_the_code_flow_and_the_apis(monkeypatch):
    """Atlas's own integration code, against the stand-in Gmail and LinkedIn."""
    from urllib.parse import parse_qs, urlencode, urlsplit

    from app.auth.sso import pkce_pair
    from app.core.settings import get_settings
    from app.e2e import apps
    from app.integrations import service
    from app.integrations.catalog import get_spec
    from app.integrations.service import IntegrationError

    standins.reset()
    monkeypatch.setattr(service, "_transport", httpx.MockTransport(standins.answer))
    settings = get_settings()
    gmail, linkedin = get_spec("gmail"), get_spec("linkedin")
    assert gmail is not None and linkedin is not None
    client = ("client-1", "secret-1")
    scopes = service.clean_scopes(gmail, None)

    def connect(spec, challenge: str | None, **options) -> str:
        query = {
            "response_type": "code",
            "client_id": client[0],
            "redirect_uri": service.callback_url(settings),
            "scope": " ".join(service.clean_scopes(spec, None)),
            "state": "s-1",
        }
        if challenge:
            query |= {"code_challenge": challenge, "code_challenge_method": "S256"}
        url = f"{spec.authorize_url.replace('{tenant}', 'common')}?{urlencode(query)}"
        back = apps.authorize(url, {"email": "Pat@E2E.example", "name": "Pat"}, **options)
        return parse_qs(urlsplit(back).query)["code"][0]

    verifier, challenge = pkce_pair()
    code = connect(gmail, challenge)
    with pytest.raises(IntegrationError, match="invalid_grant"):
        await service.exchange_code(
            gmail, client, code=code, verifier="w" * 64, requested=scopes, settings=settings
        )
    code = connect(gmail, challenge)
    tokens = await service.exchange_code(
        gmail, client, code=code, verifier=verifier, requested=scopes, settings=settings
    )
    assert tokens.refresh_token and tokens.expires_in == 3600
    assert tokens.scopes == scopes
    who = await service.identify(gmail, tokens.access_token)
    assert who.label == "pat@e2e.example" and who.account_id.startswith("google-")

    # A refresh gives a new access token; once revoked at the provider, it is refused.
    renewed = await service.refresh_tokens(gmail, client, tokens.refresh_token, scopes, settings)
    assert renewed.access_token != tokens.access_token
    await service.revoke(gmail, client, tokens.refresh_token)
    with pytest.raises(IntegrationError, match="invalid_grant"):
        await service.refresh_tokens(gmail, client, tokens.refresh_token, scopes, settings)
    with pytest.raises(IntegrationError, match="identity"):
        await service.identify(gmail, renewed.access_token)

    # Permissions narrowed on the consent page are what the token carries.
    code = connect(gmail, challenge, grant_scopes=["openid", "email"])
    narrow = await service.exchange_code(
        gmail, client, code=code, verifier=verifier, requested=scopes, settings=settings
    )
    assert narrow.scopes == ["openid", "email"]

    # LinkedIn: no PKCE, scopes come back comma separated.
    code = connect(linkedin, None)
    posted = await service.exchange_code(
        linkedin,
        client,
        code=code,
        verifier=None,
        requested=service.clean_scopes(linkedin, None),
        settings=settings,
    )
    assert set(posted.scopes) == {"openid", "profile", "email", "w_member_social"}
    assert (await service.identify(linkedin, posted.access_token)).label == "pat@e2e.example"

    recorded = json.dumps(standins.outbox("apps"))
    for secret in (verifier, tokens.access_token, tokens.refresh_token, "secret-1"):
        assert secret not in recorded
