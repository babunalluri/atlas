"""Stand-ins for the outside services Atlas calls, and the outbox that records them.

``answer(request)`` takes the outbound ``httpx.Request`` and returns the
stand-in's ``httpx.Response``; a host with no stand-in raises ``ConnectError``
as if the network were down. Every call lands in the outbox, which the tests
read through ``GET /e2e/outbox``. Secrets in URLs and headers are not recorded.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import itertools
import json
import re
import threading
import time
from collections.abc import AsyncIterator, Iterator
from typing import Any
from urllib.parse import parse_qs

import httpx

from app.e2e import apps, idp, model

# A public address the stand-in hosts resolve to. Nothing ever connects to it:
# the calls are answered before any socket opens.
STANDIN_ADDRESS = "93.184.215.14"

# The test website: knowledge crawls, REST tools and MCP discovery point here.
SITE_SUFFIX = ".e2e.example"

PUSH_SUFFIXES = (
    "fcm.googleapis.com",
    "push.services.mozilla.com",
    "push.apple.com",
    "notify.windows.com",
)

_lock = threading.Lock()
_outbox: list[dict[str, Any]] = []
_ids = itertools.count(1)
# Data the tests set up: Slack profiles, received emails, AgentMail messages, web pages.
_fixtures: dict[str, Any] = {}

DEFAULT_PAGES: dict[str, tuple[str, str]] = {
    "/": (
        "text/html",
        "<html><head><title>E2E Home</title></head><body><h1>E2E test site</h1>"
        "<p>Atlas end-to-end test home page about orbital launches.</p>"
        '<a href="/guide">Guide</a> <a href="/faq">FAQ</a></body></html>',
    ),
    "/guide": (
        "text/html",
        "<html><head><title>Guide</title></head><body><h1>Guide</h1>"
        "<p>The refund window is thirty days from delivery.</p></body></html>",
    ),
    "/faq": (
        "text/html",
        "<html><head><title>FAQ</title></head><body><h1>FAQ</h1>"
        "<p>Support hours are nine to five, Monday to Friday.</p></body></html>",
    ),
    "/robots.txt": ("text/plain", "User-agent: *\nAllow: /\n"),
}


def reset() -> None:
    with _lock:
        _outbox.clear()
        _fixtures.clear()
    model.reset()
    apps.reset()


def set_fixtures(values: dict[str, Any]) -> None:
    with _lock:
        for key, value in values.items():
            if isinstance(value, dict) and isinstance(_fixtures.get(key), dict):
                _fixtures[key].update(value)
            else:
                _fixtures[key] = value


def outbox(service: str | None = None) -> list[dict[str, Any]]:
    with _lock:
        items = list(_outbox)
    return [item for item in items if service is None or item["service"] == service]


def _fixture(key: str) -> dict[str, Any]:
    with _lock:
        value = _fixtures.get(key)
        return dict(value) if isinstance(value, dict) else {}


def logical_host(request: httpx.Request) -> str:
    """The host the caller meant (pinned fetches put the address in the URL)."""
    host = request.headers.get("host") or request.url.host or ""
    return host.split(":", 1)[0].strip("[]").lower()


def _safe_path(path: str) -> str:
    # Telegram puts the bot token in the path.
    return re.sub(r"/bot[^/]+/", "/bot<token>/", path)


def _body(request: httpx.Request) -> Any:
    try:
        raw = request.content
    except httpx.RequestNotRead:
        return None
    if not raw:
        return None
    content_type = request.headers.get("content-type", "")
    text = raw.decode("utf-8", "replace")
    if "json" in content_type or text[:1] in "{[":
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            pass
    if "x-www-form-urlencoded" in content_type:
        return {k: v[0] if len(v) == 1 else v for k, v in parse_qs(text).items()}
    return text[:4000]


SECRET_FIELDS = {
    "client_secret",
    "code",
    "code_verifier",
    "password",
    "refresh_token",
    "access_token",
    "id_token",
    "token",
}


def _redacted(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            k: ("<secret>" if k.lower() in SECRET_FIELDS else _redacted(v))
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [_redacted(v) for v in value]
    return value


def _record(
    service: str, request: httpx.Request, status: int, note: str = "", *, body: Any = None
) -> dict[str, Any]:
    body = body if body is not None else _redacted(_body(request))
    if service == "model" and isinstance(body, dict):
        # Keep what a test checks; whole prompts are large.
        body = {
            "model": body.get("model"),
            "stream": body.get("stream"),
            "tools": [(t.get("function") or {}).get("name") for t in body.get("tools") or []],
            "last_user": model._last_user_text(body.get("messages") or []),  # noqa: SLF001
            "system": next(
                (
                    model._text_of(m.get("content"))  # noqa: SLF001
                    for m in body.get("messages") or []
                    if m.get("role") in {"system", "developer"}
                ),
                "",
            )[:4000],
            "response_format": (body.get("response_format") or {}).get("type"),
        }
    entry = {
        "id": next(_ids),
        "at": time.time(),
        "service": service,
        "host": logical_host(request),
        "method": request.method,
        "path": _safe_path(request.url.path),
        "query": dict(request.url.params),
        "authorization": bool(request.headers.get("authorization")),
        "headers": {
            k: v
            for k, v in request.headers.items()
            if k.lower().startswith(("x-telegram", "x-hub", "svix", "content-type", "ttl"))
        },
        "body": body,
        "status": status,
        "note": note,
    }
    with _lock:
        _outbox.append(entry)
    return entry


def _json(request: httpx.Request, status: int, payload: Any) -> httpx.Response:
    return httpx.Response(status, json=payload, request=request)


def _model(request: httpx.Request) -> httpx.Response:
    from app.core.settings import get_settings

    body = _body(request)
    body = body if isinstance(body, dict) else {}
    if request.url.path.endswith("/embeddings"):
        _record("model", request, 200, "embeddings")
        return _json(request, 200, model.embeddings(body, get_settings().embedding_dimensions))
    payload, stream = model.chat_completion(body)
    _record("model", request, 200, "stream" if stream else "chat")
    if stream is not None:
        seconds = model.slow_seconds(body)
        if seconds:
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                stream=_Paced(stream, seconds),
                request=request,
            )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=stream,
            request=request,
        )
    seconds = model.slow_seconds(body)
    if seconds:
        return httpx.Response(
            200,
            headers={"content-type": "application/json"},
            stream=_Delayed(json.dumps(payload).encode(), seconds),
            request=request,
        )
    return _json(request, 200, payload)


class _Delayed(httpx.AsyncByteStream, httpx.SyncByteStream):
    """A whole answer given only after ``seconds``, without blocking the server."""

    def __init__(self, body: bytes, seconds: float) -> None:
        self._body = body
        self._seconds = seconds

    async def __aiter__(self) -> AsyncIterator[bytes]:
        await asyncio.sleep(self._seconds)
        yield self._body

    def __iter__(self) -> Iterator[bytes]:
        time.sleep(self._seconds)
        yield self._body


class _Paced(httpx.AsyncByteStream, httpx.SyncByteStream):
    """A streamed answer let out event by event over ``seconds``. Waits without
    blocking the server, so other requests (a cancel, say) are answered meanwhile."""

    def __init__(self, body: bytes, seconds: float) -> None:
        self._events = [event + b"\n\n" for event in body.split(b"\n\n") if event]
        self._gap = seconds / max(1, len(self._events) - 1)

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for index, event in enumerate(self._events):
            if index:
                await asyncio.sleep(self._gap)
            yield event

    def __iter__(self) -> Iterator[bytes]:
        for index, event in enumerate(self._events):
            if index:
                time.sleep(self._gap)
            yield event


def _slack(request: httpx.Request) -> httpx.Response:
    method = request.url.path.rsplit("/", 1)[-1]
    body = _body(request)
    params = dict(request.url.params)
    if isinstance(body, dict):
        params.update({k: str(v) for k, v in body.items()})
    if method == "users.info":
        profile = _fixture("slack_users").get(params.get("user", ""))
        if profile is None:
            _record("slack", request, 200, "user_not_found")
            return _json(request, 200, {"ok": False, "error": "user_not_found"})
        _record("slack", request, 200)
        return _json(request, 200, {"ok": True, "user": profile})
    _record("slack", request, 200, method)
    return _json(
        request, 200, {"ok": True, "ts": f"{time.time():.6f}", "channel": params.get("channel")}
    )


def _telegram(request: httpx.Request) -> httpx.Response:
    method = request.url.path.rsplit("/", 1)[-1]
    _record("telegram", request, 200, method)
    result: Any = True
    if method == "sendMessage":
        result = {"message_id": next(_ids), "date": int(time.time())}
    return _json(request, 200, {"ok": True, "result": result})


def _meta(request: httpx.Request) -> httpx.Response:
    _record("meta", request, 200)
    return _json(request, 200, {"messages": [{"id": f"wamid.e2e{next(_ids)}"}]})


def _agentmail(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    messages = _fixture("agentmail_messages")
    match = re.search(r"/inboxes/([^/]+)(/messages(?:/(?!send$)([^/]+))?)?(/(send|reply))?$", path)
    if match is None:
        _record("agentmail", request, 404)
        return _json(request, 404, {"message": "Not found"})
    inbox = match.group(1)
    # A key starting am_refused is refused; AgentMail has no inbox starting missing.
    if request.headers.get("authorization", "").startswith("Bearer am_refused"):
        _record("agentmail", request, 401)
        return _json(request, 401, {"message": "Invalid API key"})
    if inbox.startswith("missing"):
        _record("agentmail", request, 404)
        return _json(request, 404, {"message": "Inbox not found"})
    if request.method == "POST":
        message_id = f"<e2e-{next(_ids)}@agentmail.to>"
        _record("agentmail", request, 200, match.group(5) or "post")
        return _json(request, 200, {"message_id": message_id, "thread_id": f"thr_{inbox}"})
    if match.group(3):
        found = messages.get(match.group(3))
        _record("agentmail", request, 200 if found else 404)
        if found is None:
            return _json(request, 404, {"message": "Not found"})
        return _json(request, 200, found)
    if match.group(2):
        _record("agentmail", request, 200, "list")
        listed = [m for m in messages.values() if m.get("inbox_id", inbox) == inbox]
        return _json(request, 200, {"count": len(listed), "messages": listed})
    _record("agentmail", request, 200, "inbox")
    return _json(request, 200, {"inbox_id": inbox, "display_name": "E2E inbox"})


def _resend(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    if request.method == "GET" and "/emails/receiving/" in path:
        email_id = path.rsplit("/", 1)[-1]
        found = _fixture("resend_received").get(email_id)
        _record("resend", request, 200 if found else 404, "received")
        if found is None:
            return _json(request, 404, {"name": "not_found", "message": "Email not found"})
        return _json(request, 200, found)
    _record("resend", request, 200, "send")
    return _json(request, 200, {"id": f"e2e-email-{next(_ids)}"})


def _push(request: httpx.Request) -> httpx.Response:
    """A browser vendor's push service. An endpoint path with ``e2e-gone`` answers 410
    (the browser dropped the subscription), with ``e2e-down`` 500 (try again later).
    The encrypted message is kept (base64) so a test holding the browser's keys can read it."""
    path = request.url.path
    status = 410 if "e2e-gone" in path else 500 if "e2e-down" in path else 201
    try:
        raw = request.content
    except httpx.RequestNotRead:
        raw = b""
    body = {
        "encrypted": base64.b64encode(raw).decode(),
        "content_encoding": request.headers.get("content-encoding"),
        "vapid": request.headers.get("authorization", "").startswith("vapid t="),
    }
    _record("push", request, status, body=body)
    return httpx.Response(status, request=request)


def _razorpay(request: httpx.Request) -> httpx.Response:
    body = _body(request)
    body = body if isinstance(body, dict) else {}
    if request.url.path.endswith("/orders") and request.method == "POST":
        order = {
            "id": f"order_e2e{next(_ids)}",
            "entity": "order",
            "amount": body.get("amount"),
            "currency": body.get("currency", "INR"),
            "receipt": body.get("receipt"),
            "notes": body.get("notes") or {},
            "status": "created",
        }
        _record("razorpay", request, 200, "order")
        return _json(request, 200, order)
    if request.method == "POST" and request.url.path.endswith("/payment_links"):
        # Razorpay's page would take the payment, then send the person back to the
        # callback; here it sends them straight back (paying is the webhook's part).
        link = {
            "id": f"plink_e2e{next(_ids)}",
            "entity": "payment_link",
            "amount": body.get("amount"),
            "currency": body.get("currency", "INR"),
            "reference_id": body.get("reference_id"),
            "short_url": body.get("callback_url"),
            "notes": body.get("notes") or {},
            "status": "created",
        }
        _record("razorpay", request, 200, "payment_link")
        return _json(request, 200, link)
    if request.method == "POST" and request.url.path.endswith("/subscriptions"):
        sub = {
            "id": f"sub_e2e{next(_ids)}",
            "entity": "subscription",
            "plan_id": body.get("plan_id"),
            "notes": body.get("notes") or {},
            "status": "created",
        }
        _record("razorpay", request, 200, "subscription")
        return _json(request, 200, sub)
    if request.method == "POST" and request.url.path.endswith("/customers"):
        _record("razorpay", request, 200, "customer")
        return _json(request, 200, {"id": f"cust_e2e{next(_ids)}", "entity": "customer"})
    _record("razorpay", request, 404)
    return _json(request, 404, {"error": {"description": "No E2E stand-in"}})


# The test site's MCP server (Streamable HTTP, JSON replies): two tools.
MCP_TOOLS = [
    {
        "name": "lookup_order",
        "description": "Look up an order by its number.",
        "inputSchema": {
            "type": "object",
            "properties": {"order": {"type": "string"}},
            "required": ["order"],
        },
    },
    {
        "name": "cancel_order",
        "description": "Cancel an order.",
        "inputSchema": {
            "type": "object",
            "properties": {"order": {"type": "string"}},
            "required": ["order"],
        },
        "annotations": {"destructiveHint": True},
    },
]


def _mcp(request: httpx.Request) -> httpx.Response:
    if request.method != "POST":
        _record("mcp", request, 405)
        return httpx.Response(405, request=request)
    message = _body(request)
    if not isinstance(message, dict):
        _record("mcp", request, 400)
        return _json(request, 400, {"error": "not JSON-RPC"})
    method = message.get("method")
    _record("mcp", request, 200, str(method))
    if "id" not in message:
        return httpx.Response(202, request=request)
    result: dict[str, Any]
    if method == "initialize":
        result = {
            "protocolVersion": (message.get("params") or {}).get("protocolVersion", "2025-03-26"),
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "e2e-mcp", "version": "1.0.0"},
        }
    elif method == "tools/list":
        result = {"tools": MCP_TOOLS}
    elif method == "tools/call":
        params = message.get("params") or {}
        arguments = params.get("arguments") or {}
        text = f"MCP {params.get('name')} for {arguments.get('order')}: shipped"
        result = {"content": [{"type": "text", "text": text}], "isError": False}
    elif method == "ping":
        result = {}
    else:
        missing = {"code": -32601, "message": "Method not found"}
        return httpx.Response(
            200,
            json={"jsonrpc": "2.0", "id": message["id"], "error": missing},
            headers={"mcp-session-id": "e2e-mcp-session"},
            request=request,
        )
    reply = {"jsonrpc": "2.0", "id": message["id"], "result": result}
    return httpx.Response(
        200, json=reply, headers={"mcp-session-id": "e2e-mcp-session"}, request=request
    )


def _site(request: httpx.Request) -> httpx.Response:
    path = request.url.path or "/"
    if path == "/mcp":
        return _mcp(request)
    # Redirects the tests set up: {"site_redirects": {"/from": "https://elsewhere/to"}}.
    moved = _fixture("site_redirects").get(path)
    if isinstance(moved, str):
        _record("site", request, 307, "redirect")
        return httpx.Response(307, headers={"location": moved}, request=request)
    # A site of a test's own: {"site_hosts": {"docs-x.e2e.example": {"/": {...}}}}, each
    # page {"body" or "body_base64", "content_type", "status", "headers"}. Only its pages (and a
    # robots.txt allowing all, unless it has one) are there.
    own = _fixture("site_hosts").get(logical_host(request))
    if isinstance(own, dict):
        return _own_site_page(request, path, own)
    pages = dict(DEFAULT_PAGES)
    for page_path, page in _fixture("site_pages").items():
        pages[page_path] = (page.get("content_type", "text/html"), page.get("body", ""))
    if path.startswith("/api/echo"):
        _record("site", request, 200, "echo")
        return _json(
            request,
            200,
            {
                "method": request.method,
                "path": path,
                "query": dict(request.url.params),
                "body": _body(request),
            },
        )
    found = pages.get(path)
    if found is None:
        _record("site", request, 404)
        return httpx.Response(404, text="Not found", request=request)
    _record("site", request, 200)
    return httpx.Response(200, headers={"content-type": found[0]}, text=found[1], request=request)


def _own_site_page(request: httpx.Request, path: str, pages: dict[str, Any]) -> httpx.Response:
    page = pages.get(path)
    if page is None and path == "/robots.txt":
        page = {"content_type": "text/plain", "body": DEFAULT_PAGES["/robots.txt"][1]}
    if not isinstance(page, dict):
        _record("site", request, 404)
        return httpx.Response(404, text="Not found", request=request)
    status = int(page.get("status", 200))
    content = (
        base64.b64decode(page["body_base64"])
        if "body_base64" in page
        else str(page.get("body", "")).encode()
    )
    _record("site", request, status)
    headers = {"content-type": str(page.get("content_type", "text/html"))}
    headers.update({str(k): str(v) for k, v in (page.get("headers") or {}).items()})
    return httpx.Response(status, headers=headers, content=content, request=request)


GITHUB_API = "https://api.github.com"


def _github(request: httpx.Request) -> httpx.Response:
    """Repositories and files a test set up: {"github": {"owner/repo": {"files":
    {"ref:path": text}, "token": "needed for a private repository"}}}."""
    found = re.fullmatch(r"/repos/([^/]+)/([^/]+)(?:/contents/(.*))?", request.url.path)
    repos = _fixture("github")
    repo = repos.get(f"{found.group(1)}/{found.group(2)}") if found else None
    token = (request.headers.get("authorization") or "").split(" ", 1)[-1]
    if not found or not isinstance(repo, dict) or (repo.get("token") and repo["token"] != token):
        _record("github", request, 404, "not found")
        return _json(request, 404, {"message": "Not Found"})
    owner, name, path = found.group(1), found.group(2), found.group(3)
    url = f"{GITHUB_API}/repos/{owner}/{name}"
    if path is None:
        _record("github", request, 200, "repo")
        return _json(
            request,
            200,
            {
                "id": 1,
                "name": name,
                "full_name": f"{owner}/{name}",
                "owner": {"login": owner},
                "private": bool(repo.get("token")),
                "url": url,
                "default_branch": "main",
            },
        )
    ref = request.url.params.get("ref") or "main"
    files: dict[str, str] = {
        key.split(":", 1)[1]: value
        for key, value in (repo.get("files") or {}).items()
        if key.split(":", 1)[0] == ref
    }

    def entry(item_path: str, kind: str) -> dict[str, Any]:
        return {
            "type": kind,
            "name": item_path.rsplit("/", 1)[-1],
            "path": item_path,
            "sha": hashlib.sha1(item_path.encode(), usedforsecurity=False).hexdigest(),
            "size": len(files.get(item_path, "").encode()),
            "url": f"{url}/contents/{item_path}?ref={ref}",
        }

    if path in files:
        _record("github", request, 200, "file")
        return _json(
            request,
            200,
            {
                **entry(path, "file"),
                "encoding": "base64",
                "content": base64.b64encode(files[path].encode()).decode(),
            },
        )
    inside = sorted(item for item in files if item.startswith(f"{path}/"))
    if inside:
        _record("github", request, 200, "directory")
        return _json(request, 200, [entry(item, "file") for item in inside])
    _record("github", request, 404, "no such file")
    return _json(request, 404, {"message": "Not Found"})


def embeddings_off(tenant_id: str) -> bool:
    """A workspace the tests made act as if no OpenAI key were set, for embeddings only:
    {"embeddings_off": {"<tenant id>": true}}."""
    return bool(_fixture("embeddings_off").get(tenant_id))


def _is_model_call(request: httpx.Request) -> bool:
    return request.method == "POST" and request.url.path.endswith(
        ("/chat/completions", "/embeddings")
    )


def answer(request: httpx.Request) -> httpx.Response:
    host = logical_host(request)
    if _is_model_call(request):
        return _model(request)
    if host in idp.HOSTS or host in apps.HOSTS:
        form = _body(request)
        form = form if isinstance(form, dict) else {}
        found = apps.answer(request, host, form)
        if found is not None:
            return found
        found = idp.answer(request, form)
        if found is not None:
            _record("idp", request, found.status_code)
            return found
    if host == "slack.com" or host.endswith(".slack.com"):
        return _slack(request)
    if host == "api.telegram.org":
        return _telegram(request)
    if host == "api.github.com":
        return _github(request)
    if host == "graph.facebook.com":
        return _meta(request)
    if host == "api.agentmail.to":
        return _agentmail(request)
    if host == "api.resend.com":
        return _resend(request)
    if host == "api.razorpay.com":
        return _razorpay(request)
    if any(host == s or host.endswith(f".{s}") or host.endswith(s) for s in PUSH_SUFFIXES):
        return _push(request)
    if host == idp.ORG_HOST:
        if host_path_is_saml(request):
            return httpx.Response(404, request=request)
        form = _body(request)
        found = idp.org_answer(request, form if isinstance(form, dict) else {})
        _record("idp", request, found.status_code)
        return found
    if host.endswith(SITE_SUFFIX):
        return _site(request)
    _record("blocked", request, 0, "no stand-in")
    raise httpx.ConnectError(f"E2E mode: no stand-in for {host}", request=request)


def host_path_is_saml(request: httpx.Request) -> bool:
    """The SAML IdP's pages are visited by the browser only, never by Atlas."""
    return request.url.path.startswith("/saml/")


def is_standin_host(host: str) -> bool:
    host = host.lower().rstrip(".")
    return (
        host.endswith(SITE_SUFFIX)
        or host
        in {
            "api.openai.com",
            "slack.com",
            "api.telegram.org",
            "api.github.com",
            "graph.facebook.com",
            "api.agentmail.to",
            "api.resend.com",
            "api.razorpay.com",
        }
        or host in idp.HOSTS
        or host in apps.HOSTS
        or any(host.endswith(s) for s in PUSH_SUFFIXES)
    )


def _app_settings(email: str) -> dict[str, Any]:
    value = _fixture("apps").get(email.lower())
    return dict(value) if isinstance(value, dict) else {}


# The connected-app stand-ins read per-account settings and write to the outbox here.
apps.settings_for = _app_settings
apps.record = _record
