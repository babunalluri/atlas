"""Agent tools for connected apps, run with the running person's own connection.

Each tool asks for a fresh token when it runs (``access``), calls only its
integration's fixed API hosts, and answers in plain words when something is
missing ("connect Gmail in Settings → Integrations") rather than failing the
run. Tools that send or publish always ask for approval first, whatever the
tool's own setting says.
"""

from __future__ import annotations

import base64
import html
import json
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from typing import Any, Protocol
from urllib.parse import quote, urlsplit

import httpx

from app.integrations import service
from app.integrations.catalog import IntegrationSpec
from app.integrations.service import Access, NotConnected
from app.tools.registry import approval

MAX_TEXT = 20_000
EMAIL = re.compile(r"^[^@\s,;<>\"]+@[^@\s,;<>\"]+\.[^@\s,;<>\"]+$")


class AccessGetter(Protocol):
    def __call__(self, *, force_refresh: bool = False) -> Awaitable[Access]: ...

    def reconnect(self, connection_id: Any, reason: str) -> Awaitable[None]: ...


class ToolProblem(Exception):
    """Something the agent should be told in words."""


def _addresses(value: str, *, required: bool) -> list[str]:
    items = [item.strip() for item in re.split(r"[,;]", value or "") if item.strip()]
    if required and not items:
        raise ToolProblem("Give at least one recipient email address.")
    bad = [item for item in items if not EMAIL.fullmatch(item)]
    if bad:
        raise ToolProblem(f"These aren't email addresses: {', '.join(bad[:5])}")
    if len(items) > 50:
        raise ToolProblem("At most 50 recipients.")
    return items


def _one_line(value: str, what: str, limit: int = 300) -> str:
    if "\r" in value or "\n" in value:
        raise ToolProblem(f"The {what} must be a single line.")
    return value.strip()[:limit]


def _clip(text: str, limit: int = MAX_TEXT) -> str:
    return text if len(text) <= limit else text[:limit] + "\n…(truncated)"


def _result(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


class Caller:
    """HTTP calls for one integration, with the running person's token."""

    def __init__(self, spec: IntegrationSpec, access: AccessGetter) -> None:
        self.spec = spec
        self.access = access
        self.last: Access | None = None

    async def call(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        body: Any = None,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        host = (urlsplit(url).hostname or "").lower()
        if urlsplit(url).scheme != "https" or host not in self.spec.api_hosts:
            raise ToolProblem("That address isn't one this integration may call.")
        access = await self.access()
        for attempt in (0, 1):
            self.last = access
            try:
                async with service.http_client() as http:
                    response = await http.request(
                        method,
                        url,
                        params=params,
                        json=body,
                        headers={
                            "Authorization": f"Bearer {access.token}",
                            "Accept": "application/json",
                            **(headers or {}),
                        },
                    )
            except httpx.HTTPError as exc:
                raise ToolProblem(f"{self.spec.name} can't be reached right now.") from exc
            if response.status_code == 401 and attempt == 0:
                # Revoked or expired early: one refresh, then give up.
                access = await self.access(force_refresh=True)
                continue
            break
        if response.status_code == 401:
            await self.access.reconnect(access.connection_id, "The provider rejected the token")
            raise NotConnected(
                f"{self.spec.name} no longer accepts your connection. Reconnect it in "
                "Settings → Integrations, then try again."
            )
        if response.status_code == 403:
            raise ToolProblem(
                f"{self.spec.name} refused: your connection doesn't allow this. Ask an admin "
                "for a connection with the right permissions and reconnect."
            )
        if response.status_code == 404:
            raise ToolProblem(f"{self.spec.name} couldn't find that.")
        if response.status_code == 429:
            raise ToolProblem(f"{self.spec.name} is rate limiting; try again in a minute.")
        if response.status_code >= 400:
            raise ToolProblem(f"{self.spec.name} returned an error ({response.status_code}).")
        return response

    async def json(self, method: str, url: str, **kwargs: Any) -> Any:
        response = await self.call(method, url, **kwargs)
        if not response.content:
            return {}
        try:
            return response.json()
        except ValueError as exc:
            raise ToolProblem(f"{self.spec.name} sent an unreadable answer.") from exc


def _guard(function: Callable[..., Awaitable[str]]) -> Callable[..., Awaitable[str]]:
    """Turn missing connections and refusals into words for the agent."""

    async def run(*args: Any, **kwargs: Any) -> str:
        try:
            return await function(*args, **kwargs)
        except (NotConnected, ToolProblem) as exc:
            return str(exc)

    run.__name__ = function.__name__
    run.__qualname__ = function.__qualname__
    run.__doc__ = function.__doc__
    run.__annotations__ = function.__annotations__
    run.__wrapped__ = function  # type: ignore[attr-defined]
    return run


# ---- Gmail ----------------------------------------------------------------------------------

GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me"


def _gmail_headers(payload: dict[str, Any]) -> dict[str, str]:
    return {
        str(item.get("name", "")).lower(): str(item.get("value", ""))
        for item in payload.get("headers", [])
        if isinstance(item, dict)
    }


def _b64(data: str) -> str:
    try:
        return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)).decode(errors="replace")
    except (ValueError, TypeError):
        return ""


def _gmail_text(payload: dict[str, Any]) -> str:
    plain: list[str] = []
    rich: list[str] = []
    stack = [payload]
    while stack:
        part = stack.pop(0)
        mime = str(part.get("mimeType", ""))
        data = (part.get("body") or {}).get("data")
        if data and mime == "text/plain":
            plain.append(_b64(data))
        elif data and mime == "text/html":
            rich.append(_b64(data))
        stack.extend(item for item in part.get("parts", []) or [] if isinstance(item, dict))
    if plain:
        return "\n".join(plain)
    text = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", "\n".join(rich), flags=re.S | re.I)
    return html.unescape(re.sub(r"<[^>]+>", " ", text))


def gmail_tools(spec: IntegrationSpec, access: AccessGetter) -> list[Any]:
    api = Caller(spec, access)

    async def gmail_search(query: str = "", max_results: int = 10) -> str:
        """Search the connected Gmail mailbox.

        Args:
            query: Gmail search syntax, e.g. "from:alice newer_than:7d" (empty: newest mail).
            max_results: How many messages to return, 1 to 20.
        """
        listed = await api.json(
            "GET",
            f"{GMAIL_API}/messages",
            params={"q": query[:500], "maxResults": max(1, min(int(max_results), 20))},
        )
        found = []
        for item in listed.get("messages", [])[:20]:
            message_id = str(item.get("id", ""))
            message = await api.json(
                "GET",
                f"{GMAIL_API}/messages/{quote(message_id, safe='')}",
                params={
                    "format": "metadata",
                    "metadataHeaders": ["From", "To", "Subject", "Date"],
                },
            )
            headers = _gmail_headers(message.get("payload", {}))
            found.append(
                {
                    "id": message_id,
                    "thread_id": message.get("threadId"),
                    "from": headers.get("from", ""),
                    "to": headers.get("to", ""),
                    "subject": headers.get("subject", ""),
                    "date": headers.get("date", ""),
                    "snippet": html.unescape(str(message.get("snippet", ""))),
                }
            )
        return _result({"account": api.last.account_label if api.last else "", "messages": found})

    async def gmail_read(message_id: str) -> str:
        """Read one Gmail message: headers and text.

        Args:
            message_id: The id from gmail_search.
        """
        message = await api.json(
            "GET",
            f"{GMAIL_API}/messages/{quote(message_id.strip(), safe='')}",
            params={"format": "full"},
        )
        payload = message.get("payload", {})
        headers = _gmail_headers(payload)
        return _result(
            {
                "id": message.get("id"),
                "thread_id": message.get("threadId"),
                "from": headers.get("from", ""),
                "to": headers.get("to", ""),
                "cc": headers.get("cc", ""),
                "subject": headers.get("subject", ""),
                "date": headers.get("date", ""),
                "text": _clip(_gmail_text(payload).strip()),
            }
        )

    async def gmail_send(to: str, subject: str, body: str, cc: str = "") -> str:
        """Send an email from the connected Gmail account.

        Args:
            to: Recipient addresses, comma separated.
            subject: One-line subject.
            body: Plain-text message.
            cc: Optional copy addresses, comma separated.
        """
        message = EmailMessage()
        message["To"] = ", ".join(_addresses(to, required=True))
        if cc.strip():
            message["Cc"] = ", ".join(_addresses(cc, required=False))
        message["Subject"] = _one_line(subject, "subject")
        message.set_content(body[:MAX_TEXT])
        raw = base64.urlsafe_b64encode(message.as_bytes()).decode()
        sent = await api.json("POST", f"{GMAIL_API}/messages/send", body={"raw": raw})
        return _result({"sent": True, "id": sent.get("id"), "thread_id": sent.get("threadId")})

    return [_guard(gmail_search), _guard(gmail_read), approval(_guard(gmail_send))]


# ---- Outlook (Microsoft Graph) -------------------------------------------------------------

GRAPH = "https://graph.microsoft.com/v1.0/me"


def _recipients(addresses: list[str]) -> list[dict[str, Any]]:
    return [{"emailAddress": {"address": address}} for address in addresses]


def _parse_time(value: str, what: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise ToolProblem(
            f"The {what} must be an ISO date and time, like 2027-01-15T10:00."
        ) from exc
    return parsed


def outlook_tools(spec: IntegrationSpec, access: AccessGetter) -> list[Any]:
    api = Caller(spec, access)
    text_body = {"Prefer": 'outlook.body-content-type="text"'}

    async def outlook_search_mail(query: str = "", max_results: int = 10) -> str:
        """Search the connected Outlook mailbox, or list the newest mail.

        Args:
            query: Words to search for (empty: newest mail).
            max_results: How many messages to return, 1 to 25.
        """
        params: dict[str, Any] = {
            "$top": max(1, min(int(max_results), 25)),
            "$select": "id,subject,from,receivedDateTime,bodyPreview,isRead",
        }
        if query.strip():
            params["$search"] = '"' + query.replace('"', " ").strip()[:200] + '"'
        else:
            params["$orderby"] = "receivedDateTime desc"
        listed = await api.json("GET", f"{GRAPH}/messages", params=params)
        return _result(
            {
                "account": api.last.account_label if api.last else "",
                "messages": [
                    {
                        "id": item.get("id"),
                        "subject": item.get("subject"),
                        "from": ((item.get("from") or {}).get("emailAddress") or {}).get("address"),
                        "received": item.get("receivedDateTime"),
                        "preview": item.get("bodyPreview"),
                        "read": item.get("isRead"),
                    }
                    for item in listed.get("value", [])
                ],
            }
        )

    async def outlook_read_mail(message_id: str) -> str:
        """Read one Outlook message: sender, recipients and text.

        Args:
            message_id: The id from outlook_search_mail.
        """
        item = await api.json(
            "GET",
            f"{GRAPH}/messages/{quote(message_id.strip(), safe='')}",
            params={"$select": "subject,from,toRecipients,ccRecipients,receivedDateTime,body"},
            headers=text_body,
        )

        def emails(key: str) -> list[str]:
            return [
                str((entry.get("emailAddress") or {}).get("address", ""))
                for entry in item.get(key, []) or []
            ]

        return _result(
            {
                "subject": item.get("subject"),
                "from": ((item.get("from") or {}).get("emailAddress") or {}).get("address"),
                "to": emails("toRecipients"),
                "cc": emails("ccRecipients"),
                "received": item.get("receivedDateTime"),
                "text": _clip(str((item.get("body") or {}).get("content", "")).strip()),
            }
        )

    async def outlook_send_mail(to: str, subject: str, body: str, cc: str = "") -> str:
        """Send an email from the connected Outlook account.

        Args:
            to: Recipient addresses, comma separated.
            subject: One-line subject.
            body: Plain-text message.
            cc: Optional copy addresses, comma separated.
        """
        message: dict[str, Any] = {
            "subject": _one_line(subject, "subject"),
            "body": {"contentType": "Text", "content": body[:MAX_TEXT]},
            "toRecipients": _recipients(_addresses(to, required=True)),
        }
        if cc.strip():
            message["ccRecipients"] = _recipients(_addresses(cc, required=False))
        await api.call(
            "POST", f"{GRAPH}/sendMail", body={"message": message, "saveToSentItems": True}
        )
        return _result({"sent": True})

    async def outlook_list_events(days: int = 7, max_results: int = 20) -> str:
        """List events on the connected Outlook calendar from now on (times in UTC).

        Args:
            days: How many days ahead, 1 to 31.
            max_results: How many events, 1 to 50.
        """
        start = datetime.now(UTC)
        end = start + timedelta(days=max(1, min(int(days), 31)))
        listed = await api.json(
            "GET",
            f"{GRAPH}/calendarView",
            params={
                "startDateTime": start.isoformat(),
                "endDateTime": end.isoformat(),
                "$top": max(1, min(int(max_results), 50)),
                "$orderby": "start/dateTime",
                "$select": "id,subject,start,end,location,organizer,isOnlineMeeting",
            },
            headers={"Prefer": 'outlook.timezone="UTC"'},
        )
        return _result(
            {
                "events": [
                    {
                        "id": item.get("id"),
                        "subject": item.get("subject"),
                        "start": (item.get("start") or {}).get("dateTime"),
                        "end": (item.get("end") or {}).get("dateTime"),
                        "location": (item.get("location") or {}).get("displayName"),
                        "organizer": ((item.get("organizer") or {}).get("emailAddress") or {}).get(
                            "address"
                        ),
                        "online": item.get("isOnlineMeeting"),
                    }
                    for item in listed.get("value", [])
                ]
            }
        )

    async def outlook_create_event(
        subject: str,
        start: str,
        end: str,
        attendees: str = "",
        body: str = "",
        timezone: str = "UTC",
    ) -> str:
        """Create an event on the connected Outlook calendar (attendees get an invite).

        Args:
            subject: One-line title.
            start: Start, ISO date and time like 2027-01-15T10:00.
            end: End, ISO date and time.
            attendees: Optional attendee addresses, comma separated.
            body: Optional description.
            timezone: Time zone of start and end, e.g. UTC or Asia/Kolkata.
        """
        starts, ends = _parse_time(start, "start"), _parse_time(end, "end")
        if ends <= starts:
            raise ToolProblem("The end must be after the start.")
        zone = _one_line(timezone, "time zone", 64) or "UTC"
        event: dict[str, Any] = {
            "subject": _one_line(subject, "subject"),
            "start": {"dateTime": starts.replace(tzinfo=None).isoformat(), "timeZone": zone},
            "end": {"dateTime": ends.replace(tzinfo=None).isoformat(), "timeZone": zone},
        }
        if body.strip():
            event["body"] = {"contentType": "Text", "content": body[:MAX_TEXT]}
        if attendees.strip():
            event["attendees"] = [
                {"emailAddress": {"address": address}, "type": "required"}
                for address in _addresses(attendees, required=False)
            ]
        created = await api.json("POST", f"{GRAPH}/events", body=event)
        return _result({"created": True, "id": created.get("id"), "link": created.get("webLink")})

    async def outlook_list_files(folder: str = "", max_results: int = 25) -> str:
        """List files in a OneDrive folder of the connected account.

        Args:
            folder: Folder path like "Reports/2026" (empty: the top folder).
            max_results: How many items, 1 to 100.
        """
        path = folder.strip().strip("/")
        if ".." in path.split("/") or any(ord(char) < 32 for char in path):
            raise ToolProblem("Give a plain folder path.")
        url = (
            f"{GRAPH}/drive/root:/{quote(path, safe='/')}:/children"
            if path
            else f"{GRAPH}/drive/root/children"
        )
        listed = await api.json(
            "GET",
            url,
            params={
                "$top": max(1, min(int(max_results), 100)),
                "$select": "id,name,size,lastModifiedDateTime,webUrl,folder,file",
            },
        )
        return _result(
            {
                "items": [
                    {
                        "name": item.get("name"),
                        "kind": "folder" if item.get("folder") else "file",
                        "size": item.get("size"),
                        "modified": item.get("lastModifiedDateTime"),
                        "link": item.get("webUrl"),
                    }
                    for item in listed.get("value", [])
                ]
            }
        )

    return [
        _guard(outlook_search_mail),
        _guard(outlook_read_mail),
        approval(_guard(outlook_send_mail)),
        _guard(outlook_list_events),
        approval(_guard(outlook_create_event)),
        _guard(outlook_list_files),
    ]


# ---- LinkedIn -------------------------------------------------------------------------------

LINKEDIN = "https://api.linkedin.com"


def linkedin_tools(spec: IntegrationSpec, access: AccessGetter) -> list[Any]:
    api = Caller(spec, access)

    async def linkedin_profile() -> str:
        """The connected person's LinkedIn profile: name and email."""
        body = await api.json("GET", f"{LINKEDIN}/v2/userinfo")
        return _result({key: body.get(key) for key in ("name", "email", "locale", "picture")})

    async def linkedin_create_post(
        text: str, visibility: str = "PUBLIC", organization_id: str = ""
    ) -> str:
        """Publish a text post on LinkedIn.

        Args:
            text: The post, up to 3,000 characters.
            visibility: PUBLIC or CONNECTIONS (personal posts only).
            organization_id: Post as this company page (its numeric id) instead of the person.
        """
        text = text.strip()
        if not text:
            raise ToolProblem("The post is empty.")
        if len(text) > 3000:
            raise ToolProblem("LinkedIn posts are at most 3,000 characters.")
        organization = organization_id.strip()
        if organization and not organization.isdigit():
            raise ToolProblem("The company page id is a number.")
        me = await access()
        author = (
            f"urn:li:organization:{organization}"
            if organization
            else f"urn:li:person:{me.account_id}"
        )
        personal_only = not organization and visibility.upper() == "CONNECTIONS"
        audience = "CONNECTIONS" if personal_only else "PUBLIC"
        response = await api.call(
            "POST",
            f"{LINKEDIN}/v2/ugcPosts",
            body={
                "author": author,
                "lifecycleState": "PUBLISHED",
                "specificContent": {
                    "com.linkedin.ugc.ShareContent": {
                        "shareCommentary": {"text": text},
                        "shareMediaCategory": "NONE",
                    }
                },
                "visibility": {"com.linkedin.ugc.MemberNetworkVisibility": audience},
            },
            headers={"X-Restli-Protocol-Version": "2.0.0"},
        )
        post_id = response.headers.get("x-restli-id") or ""
        return _result({"published": True, "id": post_id})

    return [_guard(linkedin_profile), approval(_guard(linkedin_create_post))]


BUILDERS: dict[str, Callable[[IntegrationSpec, AccessGetter], list[Any]]] = {
    "gmail": gmail_tools,
    "outlook": outlook_tools,
    "linkedin": linkedin_tools,
}


def build(spec: IntegrationSpec, access: AccessGetter) -> list[Any]:
    return BUILDERS[spec.key](spec, access)
