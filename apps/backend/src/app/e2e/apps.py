"""Stand-ins for the apps people connect: Gmail, Outlook (Microsoft Graph) and LinkedIn.

Like ``idp`` for sign-in, the browser half lives in the tests: when Atlas sends the
browser to a provider's authorize URL, the test asks ``POST /e2e/apps/authorize``
for the code the provider would give, and sends the browser back to Atlas with it.
This module holds those codes and the tokens it issues, and answers what Atlas's
server calls, as the providers do:

- a code works once, for the client and redirect URI it was issued to, and (when the
  authorize request had a PKCE challenge) only with the matching verifier;
- tokens carry the scopes granted; an API call without the scope it needs is 403,
  with an unknown, expired or revoked token 401;
- a refresh token gives new access tokens until it is revoked.

Each account (by email) has a small mailbox, calendar, drive and profile. What Atlas
sends, posts or creates is kept in the outbox (services ``gmail``, ``outlook`` and
``linkedin``). Tests steer one account through the ``apps`` fixture:
``{"apps": {"<email>": {"expires_in": 60, "refresh": "refuse", "down": true,
"status": {"/messages": 429}}}}``.
"""

from __future__ import annotations

import base64
import hashlib
import itertools
import secrets
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from email import message_from_bytes, policy
from typing import Any
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

import httpx

GMAIL = "https://www.googleapis.com/auth/gmail"

# Where the browser is sent to connect, by host.
AUTHORIZE_HOSTS = {
    "accounts.google.com": "google",
    "login.microsoftonline.com": "microsoft",
    "www.linkedin.com": "linkedin",
}
HOSTS = {
    "www.linkedin.com",
    "api.linkedin.com",
    "gmail.googleapis.com",
    "graph.microsoft.com",
}

_lock = threading.Lock()
_codes: dict[str, dict[str, Any]] = {}
_access: dict[str, dict[str, Any]] = {}
_refresh: dict[str, dict[str, Any]] = {}
_ids = itertools.count(1)

# Read by the stand-ins: per-account settings, and a way to record an outbox entry.
settings_for: Callable[[str], dict[str, Any]] = lambda email: {}  # noqa: E731
record: Callable[..., Any] = lambda *args, **kwargs: None  # noqa: E731


def reset() -> None:
    with _lock:
        _codes.clear()
        _access.clear()
        _refresh.clear()


def _params(url: str) -> dict[str, str]:
    return {key: values[0] for key, values in parse_qs(urlsplit(url).query).items()}


def authorize(
    authorize_url: str,
    account: dict[str, Any] | None,
    *,
    deny: bool = False,
    grant_scopes: list[str] | None = None,
) -> str:
    """Where the provider sends the browser back: the redirect URI with a code and the
    state, or with ``error=access_denied``. ``grant_scopes`` narrows what is granted
    (a person can untick permissions on the consent page)."""
    host = (urlsplit(authorize_url).hostname or "").lower()
    provider = AUTHORIZE_HOSTS.get(host)
    if provider is None:
        raise ValueError(f"Not a connected-app provider: {host}")
    params = _params(authorize_url)
    for required in ("response_type", "client_id", "redirect_uri", "scope", "state"):
        if not params.get(required):
            raise ValueError(f"The authorize request has no {required}")
    if params["response_type"] != "code":
        raise ValueError("Only the code flow is offered")
    redirect_uri, state = params["redirect_uri"], params["state"]
    separator = "&" if "?" in redirect_uri else "?"
    if deny or account is None:
        return f"{redirect_uri}{separator}{urlencode({'error': 'access_denied', 'state': state})}"
    requested = params["scope"].split()
    scopes = [s for s in requested if grant_scopes is None or s in grant_scopes]
    code = secrets.token_urlsafe(24)
    with _lock:
        _codes[code] = {
            "provider": provider,
            "client_id": params["client_id"],
            "redirect_uri": redirect_uri,
            "challenge": params.get("code_challenge"),
            "method": params.get("code_challenge_method"),
            "account": _account(provider, account),
            "scopes": scopes,
            "authorize": params,
            "issued": time.time(),
        }
    return f"{redirect_uri}{separator}{urlencode({'code': code, 'state': state})}"


def _account(provider: str, account: dict[str, Any]) -> dict[str, Any]:
    email = str(account.get("email") or "person@e2e.example").lower()
    return {
        "email": email,
        "name": str(account.get("name") or email.split("@")[0].title()),
        "sub": str(
            account.get("sub") or f"{provider}-{hashlib.sha256(email.encode()).hexdigest()[:12]}"
        ),
    }


def _scope_text(provider: str, scopes: list[str]) -> str:
    # LinkedIn lists granted scopes with commas; the others with spaces.
    return ",".join(scopes) if provider == "linkedin" else " ".join(scopes)


def _issue(grant: dict[str, Any], *, refresh: str | None) -> dict[str, Any]:
    settings = settings_for(grant["account"]["email"])
    expires_in = int(settings.get("expires_in", 3600))
    token = f"e2e-at-{secrets.token_urlsafe(16)}"
    with _lock:
        _access[token] = {**grant, "expires_at": time.time() + expires_in, "refresh": refresh}
    body: dict[str, Any] = {
        "access_token": token,
        "token_type": "Bearer",
        "expires_in": expires_in,
        "scope": _scope_text(grant["provider"], grant["scopes"]),
    }
    return body


def _refused(request: httpx.Request, error: str = "invalid_grant") -> httpx.Response:
    return httpx.Response(400, json={"error": error}, request=request)


def _token(request: httpx.Request, form: dict[str, str]) -> httpx.Response | None:
    kind = form.get("grant_type")
    if kind == "authorization_code":
        with _lock:
            grant = _codes.pop(form.get("code", ""), None)
        if grant is None:
            return None  # Not one of ours: a sign-in code (see idp).
        if time.time() - grant["issued"] > 300:
            return _refused(request)
        verifier = form.get("code_verifier", "")
        if grant["challenge"]:
            digest = hashlib.sha256(verifier.encode()).digest()
            challenge = base64.urlsafe_b64encode(digest).decode().rstrip("=")
            if grant["method"] != "S256" or not secrets.compare_digest(
                challenge, grant["challenge"]
            ):
                return _refused(request)
        if (
            form.get("client_id") != grant["client_id"]
            or not form.get("client_secret")
            or form.get("redirect_uri") != grant["redirect_uri"]
        ):
            return _refused(request)
        if settings_for(grant["account"]["email"]).get("down"):
            raise httpx.ConnectError("E2E stand-in: the provider is down", request=request)
        refresh = None
        if settings_for(grant["account"]["email"]).get("refresh") != "none":
            refresh = f"e2e-rt-{secrets.token_urlsafe(16)}"
            with _lock:
                _refresh[refresh] = dict(grant)
        body = _issue(grant, refresh=refresh)
        if refresh:
            body["refresh_token"] = refresh
        return httpx.Response(200, json=body, request=request)
    if kind == "refresh_token":
        with _lock:
            grant = _refresh.get(form.get("refresh_token", ""))
        if grant is None or form.get("client_id") != grant["client_id"]:
            return _refused(request)
        settings = settings_for(grant["account"]["email"])
        if settings.get("down"):
            raise httpx.ConnectError("E2E stand-in: the provider is down", request=request)
        if settings.get("refresh") == "refuse" or not form.get("client_secret"):
            return _refused(request)
        if grant["provider"] == "microsoft" and not form.get("scope"):
            return _refused(request, "invalid_request")
        return httpx.Response(
            200, json=_issue(grant, refresh=form["refresh_token"]), request=request
        )
    return None


def _revoke(request: httpx.Request, form: dict[str, str], provider: str) -> httpx.Response:
    token = form.get("token", "")
    if provider == "linkedin" and not (form.get("client_id") and form.get("client_secret")):
        return httpx.Response(401, json={"error": "invalid_client"}, request=request)
    with _lock:
        known = token in _access or token in _refresh
        _access.pop(token, None)
        if _refresh.pop(token, None) is not None:
            for key in [k for k, v in _access.items() if v.get("refresh") == token]:
                _access.pop(key, None)
    record(provider, request, 200 if known else 400, "revoke", body={"known": known})
    return httpx.Response(200 if known else 400, json={}, request=request)


def expire(email: str, what: str) -> int:
    """Make an account's tokens stop working, as when a person revokes access at the
    provider: ``access`` (refreshing still works) or ``all``. Answers how many went."""
    email = email.lower()
    with _lock:
        gone = [k for k, v in _access.items() if v["account"]["email"] == email]
        if what == "all":
            gone_refresh = [k for k, v in _refresh.items() if v["account"]["email"] == email]
            for key in gone_refresh:
                _refresh.pop(key, None)
        for key in gone:
            _access.pop(key, None)
    return len(gone)


# ---- the APIs ------------------------------------------------------------------------------


def _mailbox(email: str) -> list[dict[str, Any]]:
    return [
        {
            "id": "msg-invoice",
            "thread": "thr-invoice",
            "from": "Priya Shah <priya@vendor.e2e.example>",
            "to": email,
            "cc": "",
            "subject": "Invoice 42 for December",
            "date": "Tue, 22 Dec 2026 10:15:00 +0000",
            "text": "Hello, invoice 42 is attached. Payment is due in 30 days.",
            "html": None,
            "read": False,
        },
        {
            "id": "msg-report",
            "thread": "thr-report",
            "from": "Ops Bot <ops@e2e.example>",
            "to": email,
            "cc": "team@e2e.example",
            "subject": "Weekly status",
            "date": "Mon, 21 Dec 2026 08:00:00 +0000",
            "text": None,
            "html": "<p>All systems <b>green</b> &amp; quiet.</p><script>steal()</script>",
            "read": True,
        },
    ]


def _matches(message: dict[str, Any], query: str) -> bool:
    words = [w for w in query.lower().replace('"', " ").split() if ":" not in w]
    blob = " ".join(str(message.get(k) or "") for k in ("from", "subject", "text", "html")).lower()
    return all(word in blob for word in words)


def _b64(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


def _gmail(request: httpx.Request, grant: dict[str, Any]) -> httpx.Response:
    path = request.url.path
    base = "/gmail/v1/users/me/messages"
    email = grant["account"]["email"]
    read = {f"{GMAIL}.readonly", f"{GMAIL}.modify"}
    if request.method == "POST" and path == f"{base}/send":
        if not set(grant["scopes"]) & {f"{GMAIL}.send", f"{GMAIL}.compose", f"{GMAIL}.modify"}:
            return _forbidden(request)
        raw = (_json_body(request) or {}).get("raw", "")
        parsed = message_from_bytes(
            base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)), policy=policy.default
        )
        body = parsed.get_body(preferencelist=("plain",))
        sent = {
            "from": email,
            "to": str(parsed.get("To", "")),
            "cc": str(parsed.get("Cc", "")),
            "subject": str(parsed.get("Subject", "")),
            "text": body.get_content().strip() if body else "",
        }
        number = next(_ids)
        record("gmail", request, 200, "send", body=sent)
        return _ok(request, {"id": f"sent-{number}", "threadId": f"thr-sent-{number}"})
    if request.method != "GET" or not path.startswith(base):
        return httpx.Response(404, json={"error": {"code": 404}}, request=request)
    if not set(grant["scopes"]) & read:
        return _forbidden(request)
    messages = _mailbox(email)
    if path == base:
        query = request.url.params.get("q", "")
        limit = int(request.url.params.get("maxResults", "100"))
        found = [m for m in messages if _matches(m, query)][:limit]
        record("gmail", request, 200, "list")
        return _ok(
            request,
            {"messages": [{"id": m["id"], "threadId": m["thread"]} for m in found]}
            if found
            else {"resultSizeEstimate": 0},
        )
    message_id = unquote(path[len(base) + 1 :])
    message = next((m for m in messages if m["id"] == message_id), None)
    if message is None:
        return httpx.Response(404, json={"error": {"code": 404}}, request=request)
    headers = [
        {"name": "From", "value": message["from"]},
        {"name": "To", "value": message["to"]},
        {"name": "Subject", "value": message["subject"]},
        {"name": "Date", "value": message["date"]},
    ]
    if message["cc"]:
        headers.append({"name": "Cc", "value": message["cc"]})
    payload: dict[str, Any] = {"mimeType": "multipart/alternative", "headers": headers}
    if request.url.params.get("format") == "full":
        parts = []
        if message["text"]:
            parts.append({"mimeType": "text/plain", "body": {"data": _b64(message["text"])}})
        if message["html"]:
            parts.append({"mimeType": "text/html", "body": {"data": _b64(message["html"])}})
        payload["parts"] = parts
    snippet = (message["text"] or "All systems green &amp; quiet.")[:60]
    record("gmail", request, 200, "get")
    return _ok(
        request,
        {
            "id": message["id"],
            "threadId": message["thread"],
            "snippet": snippet,
            "payload": payload,
        },
    )


def _address(value: str) -> dict[str, Any]:
    name, _, rest = value.partition("<")
    address = rest.rstrip(">") if rest else value
    return {"emailAddress": {"name": name.strip() or address, "address": address.strip()}}


def _outlook(request: httpx.Request, grant: dict[str, Any]) -> httpx.Response:
    path = request.url.path
    scopes = set(grant["scopes"])
    account = grant["account"]
    if path == "/v1.0/me" and request.method == "GET":
        if "User.Read" not in scopes:
            return _forbidden(request)
        return _ok(
            request,
            {
                "id": account["sub"],
                "mail": account["email"],
                "userPrincipalName": account["email"],
                "displayName": account["name"],
            },
        )
    if path.startswith("/v1.0/me/messages"):
        if not scopes & {"Mail.Read", "Mail.ReadWrite"}:
            return _forbidden(request)
        messages = _mailbox(account["email"])
        if path == "/v1.0/me/messages":
            query = request.url.params.get("$search", "")
            limit = int(request.url.params.get("$top", "10"))
            found = [m for m in messages if _matches(m, query)][:limit]
            record("outlook", request, 200, "list")
            return _ok(
                request,
                {
                    "value": [
                        {
                            "id": m["id"],
                            "subject": m["subject"],
                            "from": _address(m["from"]),
                            "receivedDateTime": "2026-12-22T10:15:00Z",
                            "bodyPreview": (m["text"] or "All systems green")[:60],
                            "isRead": m["read"],
                        }
                        for m in found
                    ]
                },
            )
        message_id = unquote(path.removeprefix("/v1.0/me/messages/"))
        message = next((m for m in messages if m["id"] == message_id), None)
        if message is None:
            return httpx.Response(
                404, json={"error": {"code": "ErrorItemNotFound"}}, request=request
            )
        record("outlook", request, 200, "get")
        return _ok(
            request,
            {
                "subject": message["subject"],
                "from": _address(message["from"]),
                "toRecipients": [_address(message["to"])],
                "ccRecipients": [_address(message["cc"])] if message["cc"] else [],
                "receivedDateTime": "2026-12-22T10:15:00Z",
                "body": {
                    "contentType": "text",
                    "content": message["text"] or "All systems green & quiet.",
                },
            },
        )
    if path == "/v1.0/me/sendMail" and request.method == "POST":
        if "Mail.Send" not in scopes:
            return _forbidden(request)
        record("outlook", request, 202, "send", body=_json_body(request))
        return httpx.Response(202, request=request)
    if path == "/v1.0/me/calendarView" and request.method == "GET":
        if not scopes & {"Calendars.Read", "Calendars.ReadWrite"}:
            return _forbidden(request)
        start = datetime.now(UTC).replace(microsecond=0) + timedelta(days=1)
        record("outlook", request, 200, "events")
        return _ok(
            request,
            {
                "value": [
                    {
                        "id": "evt-planning",
                        "subject": "Quarterly planning",
                        "start": {"dateTime": start.isoformat(), "timeZone": "UTC"},
                        "end": {
                            "dateTime": (start + timedelta(hours=1)).isoformat(),
                            "timeZone": "UTC",
                        },
                        "location": {"displayName": "Room 4"},
                        "organizer": _address("Lee <lee@e2e.example>"),
                        "isOnlineMeeting": True,
                    }
                ]
            },
        )
    if path == "/v1.0/me/events" and request.method == "POST":
        if "Calendars.ReadWrite" not in scopes:
            return _forbidden(request)
        number = next(_ids)
        record("outlook", request, 201, "event", body=_json_body(request))
        return httpx.Response(
            201,
            json={
                "id": f"evt-{number}",
                "webLink": f"https://outlook.office.com/calendar/item/evt-{number}",
            },
            request=request,
        )
    if path.startswith("/v1.0/me/drive/root"):
        if not scopes & {"Files.Read", "Files.ReadWrite"}:
            return _forbidden(request)
        folders = {
            "": [
                {
                    "id": "f-reports",
                    "name": "Reports",
                    "folder": {"childCount": 1},
                    "lastModifiedDateTime": "2026-12-20T09:00:00Z",
                    "webUrl": "https://onedrive.e2e.example/Reports",
                },
                {
                    "id": "f-notes",
                    "name": "notes.txt",
                    "size": 120,
                    "file": {},
                    "lastModifiedDateTime": "2026-12-19T09:00:00Z",
                    "webUrl": "https://onedrive.e2e.example/notes.txt",
                },
            ],
            "Reports": [
                {
                    "id": "f-q4",
                    "name": "Q4.xlsx",
                    "size": 20480,
                    "file": {},
                    "lastModifiedDateTime": "2026-12-18T09:00:00Z",
                    "webUrl": "https://onedrive.e2e.example/Reports/Q4.xlsx",
                },
            ],
        }
        if path == "/v1.0/me/drive/root/children":
            folder = ""
        elif path.startswith("/v1.0/me/drive/root:/") and path.endswith(":/children"):
            folder = unquote(path[len("/v1.0/me/drive/root:/") : -len(":/children")])
        else:
            folder = None
        if folder is None or folder not in folders:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}}, request=request)
        record("outlook", request, 200, "files")
        return _ok(request, {"value": folders[folder]})
    return httpx.Response(404, json={"error": {"code": "BadRequest"}}, request=request)


def _linkedin(request: httpx.Request, grant: dict[str, Any]) -> httpx.Response:
    path = request.url.path
    scopes = set(grant["scopes"])
    account = grant["account"]
    if path == "/v2/userinfo" and request.method == "GET":
        if not {"openid", "profile"} <= scopes:
            return _forbidden(request)
        return _ok(
            request,
            {
                "sub": account["sub"],
                "name": account["name"],
                "email": account["email"],
                "locale": {"country": "IN", "language": "en"},
                "picture": "https://media.e2e.example/photo.jpg",
            },
        )
    if path == "/v2/ugcPosts" and request.method == "POST":
        body = _json_body(request) or {}
        author = str(body.get("author", ""))
        if request.headers.get("x-restli-protocol-version") != "2.0.0":
            return httpx.Response(
                400, json={"message": "Restli protocol 2.0.0 expected"}, request=request
            )
        needed = (
            "w_organization_social"
            if author.startswith("urn:li:organization:")
            else "w_member_social"
        )
        if needed not in scopes:
            return _forbidden(request)
        if author.startswith("urn:li:person:") and author != f"urn:li:person:{account['sub']}":
            return _forbidden(request)
        number = next(_ids)
        record("linkedin", request, 201, "post", body=body)
        return httpx.Response(
            201, headers={"x-restli-id": f"urn:li:share:{number}"}, json={}, request=request
        )
    return httpx.Response(404, json={"message": "Not found"}, request=request)


def _ok(request: httpx.Request, payload: Any) -> httpx.Response:
    return httpx.Response(200, json=payload, request=request)


def _forbidden(request: httpx.Request) -> httpx.Response:
    record("apps", request, 403, "missing scope")
    return httpx.Response(403, json={"error": "insufficient_scope"}, request=request)


def _json_body(request: httpx.Request) -> Any:
    import json

    try:
        return json.loads(request.content or b"null")
    except ValueError:
        return None


def _bearer(request: httpx.Request) -> dict[str, Any] | None:
    header = request.headers.get("authorization", "")
    if not header.startswith("Bearer "):
        return None
    with _lock:
        grant = _access.get(header.removeprefix("Bearer ").strip())
    if grant is None or grant["expires_at"] < time.time():
        return None
    return grant


def _api(request: httpx.Request, host: str) -> httpx.Response:
    grant = _bearer(request)
    if grant is None:
        record("apps", request, 401, "token")
        return httpx.Response(401, json={"error": "invalid_token"}, request=request)
    settings = settings_for(grant["account"]["email"])
    if settings.get("down"):
        raise httpx.ConnectError("E2E stand-in: the provider is down", request=request)
    for fragment, status in (settings.get("status") or {}).items():
        if fragment in request.url.path:
            record("apps", request, int(status), "forced")
            return httpx.Response(int(status), json={"error": "forced"}, request=request)
    if host == "openidconnect.googleapis.com" and request.url.path == "/v1/userinfo":
        if "email" not in grant["scopes"]:
            return _forbidden(request)
        account = grant["account"]
        return _ok(
            request,
            {
                "sub": account["sub"],
                "email": account["email"],
                "name": account["name"],
                "email_verified": True,
            },
        )
    if host == "gmail.googleapis.com":
        return _gmail(request, grant)
    if host == "graph.microsoft.com":
        return _outlook(request, grant)
    if host == "api.linkedin.com":
        return _linkedin(request, grant)
    return httpx.Response(404, request=request)


def _recorded_token(request: httpx.Request, form: dict[str, str]) -> httpx.Response | None:
    found = _token(request, form)
    if found is not None:
        record("apps", request, found.status_code, f"token {form.get('grant_type', '')}".strip())
    return found


def answer(request: httpx.Request, host: str, form: dict[str, str]) -> httpx.Response | None:
    """The stand-in providers' server side for connected apps; None when it isn't theirs
    (a sign-in token exchange, say)."""
    path = request.url.path
    if host == "oauth2.googleapis.com" and path == "/token":
        return _recorded_token(request, form)
    if host == "login.microsoftonline.com" and path.endswith("/oauth2/v2.0/token"):
        return _recorded_token(request, form)
    if host == "www.linkedin.com" and path == "/oauth/v2/accessToken":
        return _recorded_token(request, form) or _refused(request)
    if host == "oauth2.googleapis.com" and path == "/revoke":
        return _revoke(request, form, "google")
    if host == "www.linkedin.com" and path == "/oauth/v2/revoke":
        return _revoke(request, form, "linkedin")
    if host in {"gmail.googleapis.com", "graph.microsoft.com", "api.linkedin.com"} or (
        host == "openidconnect.googleapis.com" and path == "/v1/userinfo"
    ):
        return _api(request, host)
    return None
