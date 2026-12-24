"""Fetching web pages for knowledge bases, safely, and crawling a whole site.

Every request (and every redirect hop) is checked before it is sent:

- http or https only, default ports only, no user:password in the URL;
- the host must resolve to public addresses only (no localhost, private
  ranges, link-local cloud metadata, ...), and the connection is pinned to the
  address that was checked, so a DNS answer can't change in between;
- redirects are followed by hand, at most five, each one checked again;
- responses are capped in size and time.

The crawler stays on the starting site, honours robots.txt, waits between
requests and stops at a page limit.
"""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

import httpx

from app.core.addresses import is_public_address
from app.core.logging import get_logger
from app.knowledge.extract import FORMATS, ExtractionError, extract, html_text

logger = get_logger(__name__)

USER_AGENT = "AtlasKnowledgeBot/1.0 (+knowledge base crawler)"
MAX_REDIRECTS = 5
MAX_PAGE_BYTES = 5 * 1024 * 1024
MAX_DEPTH = 6
MAX_QUEUE = 5000
_DEFAULT_PORTS = {"http": 80, "https": 443}
_SKIP_SUFFIXES = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".tif", ".tiff",
    ".mp3", ".mp4", ".wav", ".avi", ".mov", ".webm", ".ogg", ".m4a",
    ".zip", ".gz", ".tgz", ".rar", ".7z", ".tar", ".dmg", ".exe", ".msi", ".apk", ".iso",
    ".css", ".js", ".mjs", ".map", ".woff", ".woff2", ".ttf", ".eot", ".otf",
    ".xls", ".xlsx", ".ppt", ".pptx", ".xml", ".rss", ".atom",
}  # fmt: skip


class UnsafeUrl(ValueError):
    """The URL may not be fetched; the message is safe to show."""


class FetchFailed(ValueError):
    """The page could not be fetched; the message is safe to show."""


Resolver = Callable[[str, int], Awaitable[set[str]]]


async def _resolve(host: str, port: int) -> set[str]:
    loop = asyncio.get_running_loop()
    records = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return {str(record[4][0]) for record in records}


@dataclass(slots=True)
class Page:
    url: str
    status: int
    content_type: str
    body: bytes


def normalize(url: str) -> str:
    """Scheme and host in lower case, no default port, no fragment, a path of at least '/'."""
    parts = urlsplit(url.strip())
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower().rstrip(".")
    port = parts.port
    netloc = host if port in (None, _DEFAULT_PORTS.get(scheme)) else f"{host}:{port}"
    return urlunsplit((scheme, netloc, parts.path or "/", parts.query, ""))


def check_url(url: str) -> tuple[str, str, int]:
    """Scheme, host and port of a URL Atlas may fetch, or UnsafeUrl."""
    try:
        parts = urlsplit(url.strip())
        port = parts.port
    except ValueError as exc:
        raise UnsafeUrl("That isn't a valid web address") from exc
    scheme = parts.scheme.lower()
    if scheme not in _DEFAULT_PORTS:
        raise UnsafeUrl("Only http:// and https:// addresses can be fetched")
    host = (parts.hostname or "").lower().rstrip(".")
    if not host:
        raise UnsafeUrl("The address has no host")
    if parts.username or parts.password:
        raise UnsafeUrl("Addresses with a user name or password aren't allowed")
    if port not in (None, _DEFAULT_PORTS[scheme]):
        raise UnsafeUrl("Only the standard web ports (80 and 443) can be fetched")
    return scheme, host, _DEFAULT_PORTS[scheme]


@dataclass(slots=True)
class SafeFetcher:
    """GETs public web pages only. ``transport`` and ``resolver`` are test hooks."""

    timeout: float = 20.0
    max_bytes: int = MAX_PAGE_BYTES
    transport: httpx.AsyncBaseTransport | None = None
    resolver: Resolver = _resolve

    async def _addresses(self, host: str, port: int) -> list[str]:
        try:
            literal = ipaddress.ip_address(host)
        except ValueError:
            literal = None
        if host == "localhost" or host.endswith(".localhost"):
            raise UnsafeUrl("That address points at a private or internal network")
        if literal is not None:
            addresses = {str(literal)}
        else:
            try:
                addresses = await self.resolver(host, port)
            except OSError as exc:
                raise FetchFailed(f"{host} could not be found") from exc
        if not addresses:
            raise FetchFailed(f"{host} could not be found")
        for address in addresses:
            if not is_public_address(address):
                raise UnsafeUrl("That address points at a private or internal network")
        return sorted(addresses)

    async def get(self, url: str, *, accept: str = "text/html,*/*;q=0.8") -> Page:
        current = url
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(self.timeout),
            follow_redirects=False,
            transport=self.transport,
        ) as client:
            for _hop in range(MAX_REDIRECTS + 1):
                scheme, host, port = check_url(current)
                address = (await self._addresses(host, port))[0]
                parts = urlsplit(current)
                pinned_host = f"[{address}]" if ":" in address else address
                pinned = urlunsplit(
                    (scheme, f"{pinned_host}:{port}", parts.path or "/", parts.query, "")
                )
                headers = {"Host": host, "User-Agent": USER_AGENT, "Accept": accept}
                extensions = {"sni_hostname": host} if scheme == "https" else {}
                try:
                    async with client.stream(
                        "GET", pinned, headers=headers, extensions=extensions
                    ) as response:
                        if response.status_code in (301, 302, 303, 307, 308):
                            location = response.headers.get("location")
                            if not location:
                                raise FetchFailed("The site redirected without saying where")
                            current = urljoin(current, location)
                            continue
                        body = bytearray()
                        async for chunk in response.aiter_bytes():
                            body.extend(chunk)
                            if len(body) > self.max_bytes:
                                raise FetchFailed("The page is larger than 5 MB")
                        content_type = (
                            response.headers.get("content-type", "").split(";")[0].strip().lower()
                        )
                        return Page(
                            normalize(current), response.status_code, content_type, bytes(body)
                        )
                except httpx.TimeoutException as exc:
                    raise FetchFailed("The site took too long to answer") from exc
                except httpx.HTTPError as exc:
                    raise FetchFailed("The site could not be reached") from exc
        raise FetchFailed("Too many redirects")


def page_text(page: Page) -> tuple[str, str | None, str]:
    """Text, title and content type of a fetched page or document."""
    if page.status >= 400:
        raise FetchFailed(f"The site answered {page.status}")
    suffix = PurePosixPath(urlsplit(page.url).path).suffix.lower()
    if page.content_type in ("text/html", "application/xhtml+xml") or (
        not page.content_type and suffix in ("", ".html", ".htm")
    ):
        text, title = html_text(page.body.decode("utf-8", errors="replace"), url=page.url)
        if not text.strip():
            raise ExtractionError("The page has no text to index")
        return text, title, "text/html"
    name = PurePosixPath(urlsplit(page.url).path).name or "page"
    if suffix not in FORMATS:
        name = f"{name}.txt" if page.content_type.startswith("text/") else name
    extracted = extract(page.body, name, page.content_type)
    return extracted.text, extracted.title, extracted.content_type


# ---- crawling -------------------------------------------------------------------------------


def _site_hosts(host: str) -> set[str]:
    bare = host[4:] if host.startswith("www.") else host
    return {bare, f"www.{bare}"}


def _links(html: str, base: str) -> list[str]:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "lxml")
    found: list[str] = []
    for anchor in soup.find_all("a", href=True):
        rel = " ".join(anchor.get("rel") or []).lower()
        if "nofollow" in rel:
            continue
        href = str(anchor["href"]).strip()
        if not href or href.startswith(("#", "mailto:", "tel:", "javascript:", "data:")):
            continue
        found.append(urljoin(base, href))
    return found


def _wanted(url: str, hosts: set[str]) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    if parts.scheme not in _DEFAULT_PORTS or (parts.hostname or "").lower() not in hosts:
        return False
    if parts.port not in (None, _DEFAULT_PORTS[parts.scheme]):
        return False
    if PurePosixPath(parts.path).suffix.lower() in _SKIP_SUFFIXES:
        return False
    # Calendars and faceted search pages go on forever.
    return parts.query.count("&") < 3 and len(url) <= 2000


@dataclass(slots=True)
class CrawlResult:
    pages_seen: int = 0
    skipped_robots: int = 0
    errors: list[str] = field(default_factory=list)
    stopped: bool = False


PageHandler = Callable[[str, str, str | None, str], Awaitable[None]]
StopCheck = Callable[[], Awaitable[bool]]


async def crawl(
    start_url: str,
    *,
    fetcher: SafeFetcher,
    max_pages: int,
    on_page: PageHandler,
    on_error: Callable[[str, str], Awaitable[None]],
    should_stop: StopCheck,
    delay: float = 0.3,
) -> CrawlResult:
    """Breadth-first over one site. ``on_page(url, text, title, content_type)`` per page."""
    start = normalize(start_url)
    _scheme, host, _port = check_url(start)
    hosts = _site_hosts(host)
    robots = RobotFileParser()
    try:
        robots_page = await fetcher.get(urljoin(start, "/robots.txt"), accept="text/plain")
        if robots_page.status < 400:
            robots.parse(robots_page.body.decode("utf-8", errors="replace").splitlines())
        else:
            robots.parse([])
    except (FetchFailed, UnsafeUrl):
        robots.parse([])
    result = CrawlResult()
    queue: deque[tuple[str, int]] = deque([(start, 0)])
    seen = {start}
    fetched = 0
    while queue and fetched < max_pages:
        if await should_stop():
            result.stopped = True
            break
        url, depth = queue.popleft()
        if not robots.can_fetch(USER_AGENT, url):
            result.skipped_robots += 1
            continue
        fetched += 1
        try:
            page = await fetcher.get(url)
        except (FetchFailed, UnsafeUrl) as exc:
            await on_error(url, str(exc))
            continue
        result.pages_seen += 1
        if page.content_type in ("text/html", "application/xhtml+xml") and depth < MAX_DEPTH:
            html = page.body.decode("utf-8", errors="replace")
            for link in _links(html, page.url):
                normal = normalize(link)
                if normal not in seen and len(seen) < MAX_QUEUE and _wanted(normal, hosts):
                    seen.add(normal)
                    queue.append((normal, depth + 1))
        try:
            text, title, content_type = page_text(page)
        except (ExtractionError, FetchFailed) as exc:
            await on_error(url, str(exc))
        else:
            await on_page(page.url, text, title, content_type)
        if delay:
            await asyncio.sleep(delay)
    return result
