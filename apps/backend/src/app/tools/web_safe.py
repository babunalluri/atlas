"""Web-reading toolkits that can only reach the public internet.

Agno's own Website Reader, Newspaper4k, Trafilatura, llms.txt and Web Utilities
toolkits fetch with plain HTTP clients: any address, any port, redirects
followed blindly. Run inside the backend, that lets anyone who can talk to an
agent (a guest in public chat, or a prompt injected into a page) read cloud
metadata, the sandbox manager or other internal services.

These replacements keep the same toolkit keys and function names, so existing
agents keep working, but every request goes through ``SafeFetcher``: public
addresses only, the connection pinned to the checked address, every redirect
checked again, standard ports, size and time caps.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import json
from collections.abc import Awaitable, Callable, Coroutine
from typing import Any, TypeVar
from urllib.parse import urljoin

from agno.tools.toolkit import Toolkit

from app.knowledge.extract import ExtractionError, html_text
from app.knowledge.web import (
    FetchFailed,
    SafeFetcher,
    UnsafeUrl,
    crawl,
    page_text,
)

T = TypeVar("T")

# What one tool answer may hand back to the model.
MAX_TEXT = 40_000
MAX_BATCH = 10
MAX_CRAWL_PAGES = 10
MAX_LLMS_PAGES = 20


def _fetcher() -> SafeFetcher:
    return SafeFetcher()


def _run(coro: Coroutine[Any, Any, T]) -> T:
    """Run a coroutine from a sync tool call, inside or outside an event loop."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


def _clip(text: str) -> str:
    return text if len(text) <= MAX_TEXT else text[:MAX_TEXT] + "\n…(truncated)"


async def _read(url: str) -> dict[str, Any]:
    try:
        page = await _fetcher().get(url)
        text, title, _ = page_text(page)
    except (FetchFailed, UnsafeUrl, ExtractionError) as exc:
        return {"url": url, "error": str(exc)}
    return {"url": page.url, "title": title, "content": _clip(text)}


def _paired(
    toolkit_name: str, functions: dict[str, Callable[..., Awaitable[str]]]
) -> dict[str, Any]:
    """Sync and async variants of each function, under the same name."""
    sync = []
    for name, function in functions.items():

        def make(fn: Callable[..., Awaitable[str]], fn_name: str) -> Callable[..., str]:
            def call(*args: Any, **kwargs: Any) -> str:
                return _run(fn(*args, **kwargs))  # type: ignore[arg-type]

            call.__name__ = fn_name
            call.__doc__ = fn.__doc__
            call.__annotations__ = dict(fn.__annotations__)
            return call

        sync.append(make(function, name))
    return {
        "name": toolkit_name,
        "tools": sync,
        "async_tools": [(function, name) for name, function in functions.items()],
    }


class SafeWebsiteTools(Toolkit):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**_paired("website_tools", {"read_url": self.read_url}), **kwargs)

    async def read_url(self, url: str) -> str:
        """Read the text of a public web page.

        Args:
            url: The page's http(s) address.
        """
        return json.dumps(await _read(url))


class SafeNewspaper4kTools(Toolkit):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(
            **_paired("newspaper4k_tools", {"read_article": self.read_article}), **kwargs
        )

    async def read_article(self, url: str) -> str:
        """Read a public news article: its title and text.

        Args:
            url: The article's http(s) address.
        """
        return json.dumps(await _read(url))


class SafeTrafilaturaTools(Toolkit):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(
            **_paired(
                "trafilatura_tools",
                {
                    "extract_text": self.extract_text,
                    "extract_metadata_only": self.extract_metadata_only,
                    "html_to_text": self.html_to_text,
                    "extract_batch": self.extract_batch,
                    "crawl_website": self.crawl_website,
                },
            ),
            **kwargs,
        )

    async def extract_text(self, url: str) -> str:
        """Extract the readable text of a public web page.

        Args:
            url: The page's http(s) address.
        """
        found = await _read(url)
        return found.get("content") or f"Error: {found.get('error')}"

    async def extract_metadata_only(self, url: str) -> str:
        """The title and final address of a public web page.

        Args:
            url: The page's http(s) address.
        """
        found = await _read(url)
        found.pop("content", None)
        return json.dumps(found)

    async def html_to_text(self, html_content: str) -> str:
        """Turn HTML you already have into readable text. Fetches nothing.

        Args:
            html_content: The HTML.
        """
        text, _title = html_text(html_content)
        return _clip(text)

    async def extract_batch(self, urls: list[str]) -> str:
        """Read several public web pages (at most 10).

        Args:
            urls: The pages' http(s) addresses.
        """
        found = await asyncio.gather(*(_read(url) for url in urls[:MAX_BATCH]))
        return json.dumps(found)

    async def crawl_website(self, homepage_url: str) -> str:
        """Read up to 10 pages of one public site, starting at its home page.

        Args:
            homepage_url: The site's http(s) address.
        """
        pages: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []

        async def on_page(url: str, text: str, title: str | None, _type: str) -> None:
            pages.append({"url": url, "title": title, "content": text[:4000]})

        async def on_error(url: str, reason: str) -> None:
            errors.append({"url": url, "error": reason})

        async def never() -> bool:
            return False

        try:
            await crawl(
                homepage_url,
                fetcher=_fetcher(),
                max_pages=MAX_CRAWL_PAGES,
                on_page=on_page,
                on_error=on_error,
                should_stop=never,
            )
        except (FetchFailed, UnsafeUrl) as exc:
            return json.dumps({"url": homepage_url, "error": str(exc)})
        return _clip(json.dumps({"pages": pages, "errors": errors}))


class SafeLLMsTxtTools(Toolkit):
    def __init__(self, max_urls: int = MAX_LLMS_PAGES, **kwargs: Any) -> None:
        self.max_urls = max(1, min(int(max_urls), MAX_LLMS_PAGES))
        super().__init__(
            **_paired(
                "llms_txt_tools",
                {
                    "get_llms_txt_index": self.get_llms_txt_index,
                    "read_llms_txt_url": self.read_llms_txt_url,
                },
            ),
            **kwargs,
        )

    async def get_llms_txt_index(self, url: str) -> str:
        """Read a public llms.txt file and list the pages it points to.

        Args:
            url: The llms.txt address, e.g. https://example.com/llms.txt
        """
        try:
            page = await _fetcher().get(url, accept="text/plain,text/markdown,*/*;q=0.5")
        except (FetchFailed, UnsafeUrl) as exc:
            return json.dumps({"url": url, "error": str(exc)})
        if page.status >= 400:
            return json.dumps({"url": url, "error": f"The site answered {page.status}"})
        body = page.body.decode("utf-8", errors="replace")
        links = []
        for line in body.splitlines():
            start = line.find("](")
            if start == -1:
                continue
            end = line.find(")", start + 2)
            title_start = line.rfind("[", 0, start)
            if end == -1 or title_start == -1:
                continue
            links.append(
                {
                    "title": line[title_start + 1 : start],
                    "url": urljoin(page.url, line[start + 2 : end].strip()),
                }
            )
        return _clip(json.dumps({"url": page.url, "overview": body[:4000], "pages": links}))

    async def read_llms_txt_url(self, url: str) -> str:
        """Read one public documentation page listed in an llms.txt file.

        Args:
            url: The page's http(s) address.
        """
        found = await _read(url)
        return found.get("content") or f"Error: {found.get('error')}"


class SafeWebTools(Toolkit):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**_paired("web_tools", {"expand_url": self.expand_url}), **kwargs)

    async def expand_url(self, url: str) -> str:
        """Follow a public short link and return where it ends up.

        Args:
            url: The short link's http(s) address.
        """
        try:
            page = await _fetcher().get(url)
        except (FetchFailed, UnsafeUrl) as exc:
            return f"Error: {exc}"
        return page.url


SAFE_WEB_TOOLKITS: dict[str, type[Toolkit]] = {
    "website": SafeWebsiteTools,
    "newspaper4k": SafeNewspaper4kTools,
    "trafilatura": SafeTrafilaturaTools,
    "llms_txt": SafeLLMsTxtTools,
    "webtools": SafeWebTools,
}
