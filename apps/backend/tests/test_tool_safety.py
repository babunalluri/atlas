"""Built-in web tools reach only the public internet; approvals default to on.

- Agno's web-reading toolkits fetched any address: a chat guest could have an
  agent read cloud metadata or internal services. Atlas's versions go through
  SafeFetcher.
- Toolkits that change things, and MCP servers, ask for approval for every
  function that does not read as a lookup, not only for names that sound
  destructive.
- Async variants of toolkit functions are filtered and marked like the sync ones.
"""

from __future__ import annotations

import json

import httpx
import pytest

from app.knowledge.web import SafeFetcher
from app.tools.providers import (
    MCPProvider,
    ProviderBuildContext,
    PythonToolkitProvider,
    _mark_toolkit_approvals,
    is_read_only_name,
    needs_approval,
)
from app.tools.registry import SafeRestClient
from app.tools.web_safe import SAFE_WEB_TOOLKITS


def _context(approval_required: bool = False) -> ProviderBuildContext:
    return ProviderBuildContext(
        client=SafeRestClient(set()), prefix="t", headers={}, approval_required=approval_required
    )


async def _toolkit(key: str, **config):
    tools = await PythonToolkitProvider().build_tools(
        {"toolkit": key, "options": {}, **config}, _context()
    )
    return tools[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("key", sorted(SAFE_WEB_TOOLKITS))
async def test_web_toolkits_are_atlas_versions(key):
    toolkit = await _toolkit(key)
    assert isinstance(toolkit, SAFE_WEB_TOOLKITS[key])
    # Same names as Agno's, sync and async.
    assert set(toolkit.functions) == set(toolkit.async_functions)


@pytest.fixture
def internal_web(monkeypatch):
    """A fake internet where public.example resolves publicly and redirects inward."""
    seen: list[str] = []

    async def resolver(host: str, _port: int) -> set[str]:
        return {"93.184.216.34"} if host == "public.example" else {"10.0.0.5"}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(f"{request.headers['host']}{request.url.path}")
        if request.url.path == "/bounce":
            return httpx.Response(302, headers={"location": "http://169.254.169.254/latest/"})
        return httpx.Response(
            200,
            headers={"content-type": "text/html"},
            text="<html><title>Hi</title><body><p>Public page text.</p></body></html>",
        )

    fetcher = SafeFetcher(transport=httpx.MockTransport(handler), resolver=resolver)
    monkeypatch.setattr("app.tools.web_safe._fetcher", lambda: fetcher)
    return seen


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url",
    [
        "http://169.254.169.254/latest/meta-data/",
        "http://localhost:7777/admin",
        "http://127.0.0.1/",
        "http://[::1]/",
        "http://internal.example/",  # resolves to 10.0.0.5
        "http://public.example:8090/",  # non-standard port
        "file:///etc/passwd",
        "https://public.example/bounce",  # redirects to metadata
    ],
)
async def test_web_tools_refuse_internal_addresses(internal_web, url):
    website = await _toolkit("website")
    found = json.loads(await website.async_functions["read_url"].entrypoint(url=url))
    assert "error" in found and "content" not in found
    trafilatura = await _toolkit("trafilatura")
    text = await trafilatura.async_functions["extract_text"].entrypoint(url=url)
    assert text.startswith("Error:")
    webtools = await _toolkit("webtools")
    assert (await webtools.async_functions["expand_url"].entrypoint(url=url)).startswith("Error:")
    assert not any(hop.startswith("169.254") or hop.startswith("10.") for hop in internal_web)


@pytest.mark.asyncio
async def test_web_tools_read_public_pages(internal_web):
    website = await _toolkit("website")
    found = json.loads(
        await website.async_functions["read_url"].entrypoint(url="https://public.example/a")
    )
    assert "Public page text." in found["content"]
    # The sync variant (used by sync runs such as evals) works too.
    found = json.loads(website.functions["read_url"].entrypoint(url="https://public.example/a"))
    assert "Public page text." in found["content"]


@pytest.mark.parametrize(
    ("name", "side_effects", "approval"),
    [
        # Toolkits that change things: anything that isn't a lookup waits.
        ("email_user", True, True),
        ("comment_on_issue", True, True),
        ("close_issue", True, True),
        ("cancel_booking", True, True),
        ("reschedule_booking", True, True),
        ("schedule_meeting", True, True),
        ("reply_to_post", True, True),
        ("add_tracks_to_playlist", True, True),
        ("get_and_delete", True, True),
        ("get_repository", True, False),
        ("list_issues", True, False),
        ("searchIssues", True, False),
        # Read-only toolkits: only destructive-sounding names.
        ("add", False, False),
        ("delete_file", False, True),
    ],
)
def test_approval_defaults(name, side_effects, approval):
    assert needs_approval(name, side_effects=side_effects, destructive_tools=[]) is approval


def test_listed_destructive_tools_always_wait():
    assert is_read_only_name("get_secret")
    assert needs_approval("get_secret", side_effects=True, destructive_tools=["get_secret"])


@pytest.mark.parametrize("name", ["post_message", "charge", "merge_pr", "archive"])
def test_mcp_tools_that_change_things_wait(name):
    toolkit = MCPProvider()._toolkit(_mcp_config([name, "get_ticket"]), {}, "")
    assert name in toolkit.requires_confirmation_tools
    assert "get_ticket" not in toolkit.requires_confirmation_tools


def _mcp_config(tools: list[str]):
    from app.tools.providers import MCPConfig

    return MCPConfig.model_validate({"url": "https://mcp.example.com/mcp", "include_tools": tools})


class _Function:
    def __init__(self) -> None:
        self.requires_confirmation = False


class _Toolkit:
    def __init__(self) -> None:
        self.functions = {"list_projects": _Function(), "create_issue": _Function()}
        self.async_functions = {"list_projects": _Function(), "create_issue": _Function()}


def test_async_variants_are_marked():
    toolkit = _Toolkit()
    _mark_toolkit_approvals(toolkit, True, [])
    assert all(f.requires_confirmation for f in toolkit.async_functions.values())
    toolkit = _Toolkit()
    _mark_toolkit_approvals(toolkit, False, [], side_effects=True)
    assert toolkit.async_functions["create_issue"].requires_confirmation
    assert not toolkit.async_functions["list_projects"].requires_confirmation


@pytest.mark.asyncio
async def test_include_tools_filters_async_variants():
    toolkit = await _toolkit("trafilatura", include_tools=["extract_text"])
    assert list(toolkit.functions) == ["extract_text"]
    assert list(toolkit.async_functions) == ["extract_text"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("toolkit", "options"),
    [
        ("github", {"base_url": "http://169.254.169.254/api"}),
        ("github", {"base_url": "https://internal.corp.example/api"}),
        ("jira", {"server_url": "https://10.0.0.5"}),
        ("confluence", {"url": "https://wiki.attacker.example", "username": "x"}),
        ("bitbucket", {"server_url": "evil.example"}),
    ],
)
async def test_toolkit_urls_must_be_allowed_hosts(toolkit, options):
    """A toolkit sends the tenant's credential to these addresses."""
    from fastapi import HTTPException

    from app.api.tools import _validate_targets
    from app.core.settings import get_settings

    settings = get_settings().model_copy(update={"allowed_outbound_hosts": {"api.github.com"}})
    with pytest.raises(HTTPException) as refused:
        await _validate_targets(
            "python_toolkit", {"toolkit": toolkit, "options": options}, settings
        )
    assert refused.value.status_code == 422


def test_toolkit_option_urls():
    from app.tools.providers import toolkit_option_urls

    assert toolkit_option_urls(
        {"server_url": "api.bitbucket.org", "username": "me", "base_url": "https://x.example"}
    ) == ["https://api.bitbucket.org", "https://x.example"]


def test_atlas_web_toolkits_match_the_catalog_list():
    from app.tools.toolkit_catalog import ATLAS_WEB_TOOLKITS

    assert set(SAFE_WEB_TOOLKITS) == ATLAS_WEB_TOOLKITS


@pytest.mark.parametrize("transport", ["streamable-http", "sse"])
def test_mcp_calls_do_not_follow_redirects(transport):
    """The server's address is checked when saved; a redirect must not take the call,
    and its headers, anywhere else."""
    from dataclasses import asdict

    from app.tools.providers import MCPConfig, no_redirect_mcp_client

    config = MCPConfig.model_validate(
        {"url": "https://mcp.example.com/mcp", "transport": transport, "include_tools": ["x"]}
    )
    toolkit = MCPProvider()._toolkit(config, {"Authorization": "Bearer t"}, "")
    # Agno hands these to the SDK's client as keyword arguments.
    sent = asdict(toolkit.server_params)
    assert sent["httpx_client_factory"] is no_redirect_mcp_client
    assert sent["url"] == "https://mcp.example.com/mcp"
    client = no_redirect_mcp_client(headers={"a": "b"})
    assert client.follow_redirects is False
