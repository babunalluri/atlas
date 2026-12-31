"""Knowledge bases: formats, safe fetching, site crawls, keyword-only indexing, attaching.

Nothing here reaches the internet or an embedding provider: web requests go to
an httpx.MockTransport behind a fake resolver, and embeddings are a
deterministic bag of words.
"""

from __future__ import annotations

import hashlib
import io
import uuid
import zipfile

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.core.after_commit import drain
from app.core.settings import get_settings
from app.db.models import AuditEvent, KnowledgeChunk, Role, Tenant
from app.knowledge import crawl_jobs, indexing, web
from app.knowledge.attach import ids_from_config, store_ids
from app.knowledge.embeddings import EmbeddingService
from app.knowledge.extract import ExtractionError, extract
from app.main import app
from app.storage.documents import reset_document_store_for_tests
from app.tenancy.context import TenantContext

DIM = 1536
OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")
PUBLIC_IP = "93.184.216.34"


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


# ---- documents ------------------------------------------------------------------------------


def pdf_bytes(lines: list[str]) -> bytes:
    stream = "BT /F1 12 Tf 72 720 Td " + " ".join(f"({line}) Tj 0 -16 Td" for line in lines)
    stream += " ET"
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
        "/Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(out.tell())
        out.write(f"{number} 0 obj\n{body}\nendobj\n".encode())
    xref = out.tell()
    out.write(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        out.write(f"{offset:010d} 00000 n \n".encode())
    out.write(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF".encode()
    )
    return out.getvalue()


def docx_bytes(text: str) -> bytes:
    import docx

    document = docx.Document()
    document.add_paragraph(text)
    table = document.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text = "Plan"
    table.rows[0].cells[1].text = "Gold"
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def odt_bytes() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(
            "content.xml",
            '<?xml version="1.0"?><office:document-content '
            'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
            'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body>'
            "<office:text><text:h>Shipping</text:h><text:p>We ship <text:span>worldwide"
            "</text:span> in 3 days.</text:p></office:text></office:body>"
            "</office:document-content>",
        )
    return buffer.getvalue()


def test_every_supported_format_gives_text():
    assert "Hello PDF world" in extract(pdf_bytes(["Hello PDF world"]), "a.pdf").text
    word = extract(docx_bytes("Refunds take five days."), "a.docx")
    assert "Refunds take five days." in word.text and "Plan | Gold" in word.text
    assert extract(odt_bytes(), "a.odt").text == "Shipping\nWe ship worldwide in 3 days."
    rtf = rb"{\rtf1\ansi{\fonttbl{\f0 Arial;}}\f0 Hello \b bold\b0  world\par Caf\'e9 \u8212? x}"
    assert extract(rtf, "a.rtf").text == "Hello bold world\nCafé — x"
    legacy = (
        b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
        + b"\x00" * 64
        + "The invoice is due within thirty days of delivery.".encode("utf-16-le")
    )
    assert "invoice is due within thirty days" in extract(legacy, "old.doc").text
    rows = extract(b"name,price\nGold,10\nSilver,\n", "prices.csv").text
    assert rows == "name: Gold; price: 10\nname: Silver"
    page = extract(
        b"<html><title>T</title><body><p>Body text of the page.</p></body></html>", "p.html"
    )
    assert "Body text of the page." in page.text and page.title == "T"
    # The extension decides, whatever MIME type the browser sent.
    assert extract(b"plain words", "notes.md", "application/octet-stream").text == "plain words"


@pytest.mark.parametrize(
    ("data", "name", "message"),
    [
        (b"x", "tool.exe", "Unsupported file type"),
        (b"%PDF-broken", "a.pdf", "Couldn't read this PDF"),
        (b"not a zip", "a.docx", "damaged"),
        (b"   \n ", "a.txt", "no text"),
        (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\x00" * 100, "a.doc", "save it as .docx"),
        (b"{\\rtf1 }", "a.rtf", "no text"),
    ],
)
def test_unreadable_files_get_a_plain_reason(data, name, message):
    with pytest.raises(ExtractionError, match=message):
        extract(data, name)


def test_zip_bombs_are_refused(monkeypatch):
    monkeypatch.setattr("app.knowledge.extract.MAX_UNZIPPED_BYTES", 1000)
    with pytest.raises(ExtractionError, match="expands"):
        extract(docx_bytes("x" * 5000), "big.docx")


# ---- safe fetching --------------------------------------------------------------------------


def _resolver(table: dict[str, str]):
    async def resolve(host: str, _port: int) -> set[str]:
        return {table.get(host, PUBLIC_IP)}

    return resolve


def _fetcher(handler, table=None) -> web.SafeFetcher:
    return web.SafeFetcher(transport=httpx.MockTransport(handler), resolver=_resolver(table or {}))


@pytest.mark.asyncio
async def test_fetcher_refuses_private_and_odd_addresses():
    calls: list[httpx.Request] = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, html="<p>hi</p>")

    fetcher = _fetcher(handler, {"intranet.test": "10.0.0.5", "meta.test": "169.254.169.254"})
    for url in (
        "http://localhost/",
        "http://127.0.0.1/admin",
        "http://intranet.test/",
        "http://meta.test/latest/meta-data/",
        "http://[::1]/",
    ):
        with pytest.raises(web.UnsafeUrl, match="private or internal"):
            await fetcher.get(url)
    for url, reason in (
        ("ftp://example.test/", "Only http"),
        ("http://example.test:8080/", "standard web ports"),
        ("https://user:pw@example.test/", "user name or password"),
    ):
        with pytest.raises(web.UnsafeUrl, match=reason):
            await fetcher.get(url)
    assert calls == []


@pytest.mark.asyncio
async def test_fetcher_pins_the_checked_address_and_checks_every_redirect():
    seen: list[tuple[str, str]] = []

    def handler(request):
        seen.append((request.url.host, request.headers["host"]))
        if request.headers["host"] == "example.test":
            if request.url.path == "/moved":
                return httpx.Response(302, headers={"location": "http://evil.test/steal"})
            return (
                httpx.Response(301, headers={"location": "/final"})
                if request.url.path == "/"
                else (httpx.Response(200, html="<p>Final page</p>"))
            )
        return httpx.Response(200, html="<p>should not be reached</p>")

    fetcher = _fetcher(handler, {"evil.test": "192.168.1.1"})
    page = await fetcher.get("http://example.test/")
    assert page.url == "http://example.test/final" and page.status == 200
    # The connection goes to the checked IP; the site name travels in the Host header.
    assert seen[0] == (PUBLIC_IP, "example.test")
    with pytest.raises(web.UnsafeUrl):
        await fetcher.get("http://example.test/moved")
    assert all(host != "evil.test" for _ip, host in seen)


@pytest.mark.asyncio
async def test_fetcher_caps_size_and_redirect_loops(monkeypatch):
    def handler(request):
        if request.url.path == "/loop":
            return httpx.Response(302, headers={"location": "/loop"})
        return httpx.Response(200, content=b"x" * 2000, headers={"content-type": "text/plain"})

    fetcher = _fetcher(handler)
    fetcher.max_bytes = 1000
    with pytest.raises(web.FetchFailed, match="larger"):
        await fetcher.get("http://example.test/big")
    with pytest.raises(web.FetchFailed, match="Too many redirects"):
        await fetcher.get("http://example.test/loop")


SITE = {
    "/robots.txt": ("text/plain", "User-agent: *\nDisallow: /private\n"),
    "/": (
        "text/html",
        "<html><title>Home</title><body><p>Welcome to Acme support, we help with orders.</p>"
        '<a href="/about">About</a> <a href="/private/x">Private</a> '
        '<a href="https://elsewhere.test/">Other site</a> <a href="/logo.png">Logo</a> '
        '<a href="/guide.pdf">Guide</a> <a href="/about#team">Team</a></body></html>',
    ),
    "/about": (
        "text/html",
        "<html><title>About</title><body><p>Acme was founded in 1999 and ships "
        'worldwide.</p><a href="/">Home</a><a href="/missing">Gone</a></body></html>',
    ),
    "/private/x": ("text/html", "<p>secret</p>"),
}


def site_handler(requests: list[str]):
    def handler(request):
        host = request.headers["host"]
        requests.append(f"{host}{request.url.path}")
        if host != "acme.test":
            return httpx.Response(200, html="<p>other site</p>")
        if request.url.path == "/guide.pdf":
            return httpx.Response(
                200,
                content=pdf_bytes(["Returns are free for 30 days"]),
                headers={"content-type": "application/pdf"},
            )
        if request.url.path in SITE:
            content_type, body = SITE[request.url.path]
            return httpx.Response(200, text=body, headers={"content-type": content_type})
        return httpx.Response(404, text="not found")

    return handler


@pytest.mark.asyncio
async def test_crawl_stays_on_site_and_honours_robots():
    requests: list[str] = []
    pages: list[tuple[str, str | None]] = []
    errors: list[str] = []

    async def on_page(url, text, title, content_type):
        pages.append((url, title))

    async def on_error(url, message):
        errors.append(url)

    async def never():
        return False

    result = await web.crawl(
        "http://acme.test/",
        fetcher=_fetcher(site_handler(requests)),
        max_pages=20,
        on_page=on_page,
        on_error=on_error,
        should_stop=never,
        delay=0,
    )
    urls = [url for url, _ in pages]
    assert urls == ["http://acme.test/", "http://acme.test/about", "http://acme.test/guide.pdf"]
    assert pages[0][1] == "Home"
    assert errors == ["http://acme.test/missing"]  # 404
    assert result.skipped_robots == 1
    assert not any("elsewhere.test" in item or "private" in item for item in requests)
    assert not any(item.endswith(".png") for item in requests)

    limited: list[str] = []

    async def collect(url, *_):
        limited.append(url)

    await web.crawl(
        "http://acme.test/",
        fetcher=_fetcher(site_handler([])),
        max_pages=1,
        on_page=collect,
        on_error=on_error,
        should_stop=never,
        delay=0,
    )
    assert limited == ["http://acme.test/"]


# ---- the API --------------------------------------------------------------------------------


def _vector(text: str) -> list[float]:
    vector = [0.0] * DIM
    for term in set(text.lower().split()):
        vector[int(hashlib.sha256(term.encode()).hexdigest(), 16) % DIM] += 1.0
    return vector


@pytest.fixture
def kb_env(http_db, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setenv("DOCUMENT_UPLOAD_DIR", str(tmp_path / "docs"))
    get_settings.cache_clear()
    reset_document_store_for_tests()
    state = {"embeddings": False, "requests": []}

    async def embed(texts):
        return [_vector(text) for text in texts]

    async def embedder_for(_session, _context):
        if state["embeddings"]:
            return EmbeddingService(api_key=None, embed_callable=embed)
        return EmbeddingService(api_key=None)

    monkeypatch.setattr(indexing, "embedder_for", embedder_for)
    monkeypatch.setattr(
        crawl_jobs,
        "fetcher_factory",
        lambda: _fetcher(site_handler(state["requests"]), {"intranet.test": "10.1.2.3"}),
    )
    monkeypatch.setattr(crawl_jobs, "crawl_delay", 0)
    yield {**http_db, "state": state, "tmp": tmp_path}
    get_settings.cache_clear()
    reset_document_store_for_tests()


async def _create(client, headers, name="company_docs", description="Policies and product docs"):
    return await client.post(
        "/admin/knowledge/bases",
        json={"name": name, "description": description},
        headers=headers,
    )


@pytest.mark.asyncio
async def test_create_rules_upload_and_keyword_search(kb_env):
    tenant_id = kb_env["tenant_id"]
    admin = _headers(tenant_id)
    async with _client() as client:
        for name, description, status in (
            ("no spaces allowed", "Long enough text", 422),
            ("ab", "Long enough text", 422),
            ("good_name", "short", 422),
        ):
            response = await _create(client, admin, name, description)
            assert response.status_code == status, (name, response.text)
        created = await _create(client, admin)
        assert created.status_code == 201, created.text
        base = created.json()
        assert base["description"] == "Policies and product docs" and base["documents"] == 0
        assert (await _create(client, admin, "COMPANY_DOCS")).status_code == 409

        files = [
            (
                "files",
                (
                    "refunds.docx",
                    docx_bytes("Refunds take five working days."),
                    "application/octet-stream",
                ),
            ),
            (
                "files",
                (
                    "guide.pdf",
                    pdf_bytes(["Shipping is free over fifty dollars"]),
                    "application/pdf",
                ),
            ),
            ("files", ("notes.md", b"# Notes\nOur office opens at nine.", "text/markdown")),
            ("files", ("broken.pdf", b"%PDF-nope", "application/pdf")),
            ("files", ("virus.exe", b"MZ", "application/octet-stream")),
        ]
        uploaded = await client.post(
            f"/admin/knowledge/bases/{base['id']}/documents", files=files, headers=admin
        )
        assert uploaded.status_code == 201, uploaded.text
        result = uploaded.json()
        assert [item["metadata"]["filename"] for item in result["added"]] == [
            "refunds.docx",
            "guide.pdf",
            "notes.md",
        ]
        assert all(item["status"] == "ready" for item in result["added"])
        # No embedding credential: stored and searchable by keywords.
        assert all(item["metadata"]["keyword_only"] for item in result["added"])
        assert {item["filename"] for item in result["failed"]} == {"broken.pdf", "virus.exe"}
        again = await client.post(
            f"/admin/knowledge/bases/{base['id']}/documents",
            files=[("files", ("copy.md", b"# Notes\nOur office opens at nine.", "text/markdown"))],
            headers=admin,
        )
        assert again.json()["duplicates"] and not again.json()["added"]

        found = await client.post(
            f"/admin/knowledge/bases/{base['id']}/search",
            json={"query": "how long do refunds take"},
            headers=admin,
        )
        hits = found.json()
        assert hits and "Refunds take five working days." in hits[0]["content"]
        assert hits[0]["metadata"]["matched_by"] == "keywords"

        detail = (await client.get(f"/admin/knowledge/bases/{base['id']}", headers=admin)).json()
        assert detail["documents"] == 3 and detail["ready"] == 3
        assert detail["keyword_only_chunks"] == detail["chunks"] > 0
        assert detail["embeddings_available"] is False
        refused = await client.post(f"/admin/knowledge/bases/{base['id']}/embed", headers=admin)
        assert refused.status_code == 409

        kb_env["state"]["embeddings"] = True
        embedded = await client.post(f"/admin/knowledge/bases/{base['id']}/embed", headers=admin)
        assert embedded.json() == {"embedded": detail["chunks"], "pending": 0}
        meaning = await client.post(
            f"/admin/knowledge/bases/{base['id']}/search",
            json={"query": "Shipping is free over fifty dollars"},
            headers=admin,
        )
        assert meaning.json()[0]["metadata"]["matched_by"] == "meaning"
        assert "Shipping is free" in meaning.json()[0]["content"]

        renamed = await client.patch(
            f"/admin/knowledge/bases/{base['id']}",
            json={"name": "support-docs", "description": "Everything support needs"},
            headers=admin,
        )
        assert renamed.json()["name"] == "support-docs"
        bad = await client.patch(
            f"/admin/knowledge/bases/{base['id']}", json={"description": "tiny"}, headers=admin
        )
        assert bad.status_code == 422

        listed = (await client.get("/admin/knowledge/bases", headers=admin)).json()
        assert [item["name"] for item in listed] == ["support-docs"]
        assert listed[0]["documents"] == 3 and listed[0]["created_at"]

        member = _headers(tenant_id, "user-1", Role.end_user)
        assert (await client.get("/admin/knowledge/bases", headers=member)).status_code == 403

        source_id = result["added"][0]["id"]
        reindexed = await client.post(
            f"/admin/knowledge/sources/{source_id}/reindex", headers=admin
        )
        assert reindexed.json()["status"] == "ready"
        assert reindexed.json()["metadata"]["keyword_only"] is False

    async with kb_env["factory"]() as session:
        actions = set((await session.scalars(select(AuditEvent.action))).all())
    assert {"knowledge.create", "knowledge.update", "knowledge.document.add"} <= actions


@pytest.mark.asyncio
async def test_single_pages_and_store_uris_are_guarded(kb_env):
    tenant_id = kb_env["tenant_id"]
    admin = _headers(tenant_id)
    async with _client() as client:
        base = (await _create(client, admin)).json()
        page = await client.post(
            f"/admin/knowledge/bases/{base['id']}/ingest/url",
            json={"url": "http://acme.test/about"},
            headers=admin,
        )
        assert page.status_code == 201, page.text
        assert page.json()["metadata"]["source_url"] == "http://acme.test/about"
        assert page.json()["metadata"]["title"] == "About"
        for url in ("http://intranet.test/", "http://127.0.0.1:8000/", "file:///etc/passwd"):
            blocked = await client.post(
                f"/admin/knowledge/bases/{base['id']}/ingest/url",
                json={"url": url},
                headers=admin,
            )
            assert blocked.status_code == 422, url

        # Another workspace's stored file can't be pulled in by its URI.
        docs = kb_env["tmp"] / "docs"
        foreign = docs / str(OTHER_TENANT) / "secret.md"
        foreign.parent.mkdir(parents=True)
        foreign.write_text("Globex secret plans")
        stolen = await client.post(
            f"/admin/knowledge/bases/{base['id']}/ingest/s3",
            json={"uri": foreign.resolve().as_uri()},
            headers=admin,
        )
        assert stolen.status_code == 404
        own = docs / str(tenant_id) / "handbook.md"
        own.parent.mkdir(parents=True, exist_ok=True)
        own.write_text("The handbook says hello")
        mine = await client.post(
            f"/admin/knowledge/bases/{base['id']}/ingest/s3",
            json={"uri": own.resolve().as_uri()},
            headers=admin,
        )
        assert mine.status_code == 201, mine.text


@pytest.mark.asyncio
async def test_crawl_runs_in_the_background_and_updates_changed_pages(kb_env):
    tenant_id = kb_env["tenant_id"]
    admin = _headers(tenant_id)
    async with _client() as client:
        base = (await _create(client, admin)).json()
        started = await client.post(
            f"/admin/knowledge/bases/{base['id']}/crawl",
            json={"url": "http://acme.test/", "max_pages": 10},
            headers=admin,
        )
        assert started.status_code == 202, started.text
        assert started.json()["status"] == "queued"
        await drain()
        crawls = (
            await client.get(f"/admin/knowledge/bases/{base['id']}/crawls", headers=admin)
        ).json()
        crawl = crawls[0]
        assert crawl["status"] == "completed", crawl
        assert crawl["pages_indexed"] == 3 and crawl["pages_failed"] == 1
        assert crawl["pages_skipped"] == 1 and crawl["pages_fetched"] == 4
        assert crawl["failures"][0]["url"] == "http://acme.test/missing"
        sources = (
            await client.get(f"/admin/knowledge/bases/{base['id']}/sources", headers=admin)
        ).json()
        assert {item["kind"] for item in sources} == {"web"}
        assert {item["metadata"]["source_url"] for item in sources} == {
            "http://acme.test/",
            "http://acme.test/about",
            "http://acme.test/guide.pdf",
        }
        hits = await client.post(
            f"/admin/knowledge/bases/{base['id']}/search",
            json={"query": "when was acme founded"},
            headers=admin,
        )
        assert "founded in 1999" in hits.json()[0]["content"]

        # Crawl again after the About page changed: one update, the rest unchanged.
        SITE["/about"] = (
            "text/html",
            "<html><title>About</title><body><p>Acme was founded in 2001 and ships "
            "worldwide.</p></body></html>",
        )
        try:
            await client.post(
                f"/admin/knowledge/bases/{base['id']}/crawl",
                json={"url": "http://acme.test/", "max_pages": 10},
                headers=admin,
            )
            await drain()
        finally:
            SITE["/about"] = (
                "text/html",
                "<html><title>About</title><body><p>Acme was founded in 1999 and ships "
                'worldwide.</p><a href="/">Home</a><a href="/missing">Gone</a></body></html>',
            )
        second = (
            await client.get(f"/admin/knowledge/bases/{base['id']}/crawls", headers=admin)
        ).json()[0]
        assert (second["pages_indexed"], second["pages_unchanged"]) == (1, 2), second
        sources = (
            await client.get(f"/admin/knowledge/bases/{base['id']}/sources", headers=admin)
        ).json()
        assert len(sources) == 3
        hits = await client.post(
            f"/admin/knowledge/bases/{base['id']}/search",
            json={"query": "when was acme founded"},
            headers=admin,
        )
        assert "founded in 2001" in hits.json()[0]["content"]

        bad = await client.post(
            f"/admin/knowledge/bases/{base['id']}/crawl",
            json={"url": "http://intranet.test/", "max_pages": 5},
            headers=admin,
        )
        assert bad.status_code == 202
        await drain()
        failed = (
            await client.get(f"/admin/knowledge/bases/{base['id']}/crawls", headers=admin)
        ).json()[0]
        assert failed["status"] == "failed" and "private" in failed["error"]


@pytest.mark.asyncio
async def test_one_crawl_per_base_and_stopping(kb_env, monkeypatch):
    tenant_id = kb_env["tenant_id"]
    admin = _headers(tenant_id)
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with _client() as client:
        base = (await _create(client, admin)).json()
        # Hold the crawl back so it stays queued while we look at it.
        monkeypatch.setattr(crawl_jobs, "run_crawl", lambda *_a, **_k: _noop())
        first = await client.post(
            f"/admin/knowledge/bases/{base['id']}/crawl",
            json={"url": "http://acme.test/"},
            headers=admin,
        )
        busy = await client.post(
            f"/admin/knowledge/bases/{base['id']}/crawl",
            json={"url": "http://acme.test/"},
            headers=admin,
        )
        assert busy.status_code == 409
        stopped = await client.post(
            f"/admin/knowledge/crawls/{first.json()['id']}/stop", headers=admin
        )
        assert stopped.json()["status"] == "stopping"
        await drain()

    async with kb_env["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        await crawl_jobs.run_crawl(uuid.UUID(first.json()["id"]), ctx)  # stopping: does nothing
    async with _client() as client:
        crawl = (
            await client.get(f"/admin/knowledge/bases/{base['id']}/crawls", headers=admin)
        ).json()
        assert crawl[0]["status"] == "stopping" and crawl[0]["pages_fetched"] == 0
        assert (
            await client.post(f"/admin/knowledge/crawls/{uuid.uuid4()}/stop", headers=admin)
        ).status_code == 404


@pytest.mark.asyncio
async def test_a_crawl_start_address_is_checked_as_given(kb_env, monkeypatch):
    """Credentials aren't quietly dropped, and a malformed port is refused, not a 500."""
    admin = _headers(kb_env["tenant_id"])
    monkeypatch.setattr(crawl_jobs, "run_crawl", lambda *_a, **_k: _noop())
    async with _client() as client:
        base = (await _create(client, admin)).json()
        for url, message in [
            (
                "http://user:secret@acme.test/",
                "Addresses with a user name or password aren't allowed",
            ),
            ("http://acme.test:99999/", "That isn't a valid web address"),
            ("http://acme.test:8080/", "Only the standard web ports (80 and 443) can be fetched"),
        ]:
            refused = await client.post(
                f"/admin/knowledge/bases/{base['id']}/crawl", json={"url": url}, headers=admin
            )
            assert refused.status_code == 409, url
            assert refused.json()["detail"] == message
        crawls = await client.get(f"/admin/knowledge/bases/{base['id']}/crawls", headers=admin)
        assert crawls.json() == []


async def _noop():
    return None


@pytest.mark.asyncio
async def test_other_workspaces_bases_are_invisible(kb_env):
    tenant_id = kb_env["tenant_id"]
    async with kb_env["factory"]() as session:
        session.add(Tenant(id=OTHER_TENANT, auth_org_id="org_globex", slug="globex", name="Globex"))
        await session.commit()
    globex = _headers(OTHER_TENANT)
    acme = _headers(tenant_id)
    async with _client() as client:
        theirs = (await _create(client, globex, "globex_docs")).json()
        assert (
            await _create(client, acme, "globex_docs")
        ).status_code == 201  # names are per workspace
        for method, path, body in (
            ("get", f"/admin/knowledge/bases/{theirs['id']}", None),
            ("patch", f"/admin/knowledge/bases/{theirs['id']}", {"description": "hijacked text"}),
            ("delete", f"/admin/knowledge/bases/{theirs['id']}", None),
            ("post", f"/admin/knowledge/bases/{theirs['id']}/crawl", {"url": "http://acme.test/"}),
            ("post", f"/admin/knowledge/bases/{theirs['id']}/search", {"query": "x"}),
            ("post", f"/admin/knowledge/bases/{theirs['id']}/embed", None),
        ):
            response = await client.request(method, path, json=body, headers=acme)
            assert response.status_code == 404, (method, path, response.status_code)
        agent = await client.post(
            "/admin/agents",
            json={"slug": "snoop", "name": "Snoop", "knowledge_base_ids": [theirs["id"]]},
            headers=acme,
        )
        assert agent.status_code == 422


# ---- attaching ------------------------------------------------------------------------------


def test_attach_helpers_read_old_and_new_shapes():
    first, second = uuid.uuid4(), uuid.uuid4()
    assert ids_from_config({"knowledge_base_id": str(first)}) == [first]
    config: dict = {}
    store_ids(config, [first, second, first])
    assert config == {
        "knowledge_base_ids": [str(first), str(second)],
        "knowledge_base_id": str(first),
    }
    assert ids_from_config(config) == [first, second]
    store_ids(config, [])
    assert config == {} and ids_from_config({"knowledge_base_ids": ["junk"]}) == []


@pytest.mark.asyncio
async def test_agents_and_teams_search_several_bases(kb_env, monkeypatch):
    tenant_id = kb_env["tenant_id"]
    admin = _headers(tenant_id)
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with _client() as client:
        refunds = (await _create(client, admin, "refunds", "How refunds work")).json()
        shipping = (await _create(client, admin, "shipping", "How shipping works")).json()
        for base, text in (
            (refunds, b"Refunds take five working days after we receive the item."),
            (shipping, b"Parcels ship within two days by courier."),
        ):
            await client.post(
                f"/admin/knowledge/bases/{base['id']}/documents",
                files=[("files", ("doc.txt", text, "text/plain"))],
                headers=admin,
            )
        agent = await client.post(
            "/admin/agents",
            json={
                "slug": "helper",
                "name": "Helper",
                "knowledge_base_ids": [refunds["id"], shipping["id"]],
            },
            headers=admin,
        )
        assert agent.status_code == 201, agent.text
        assert agent.json()["knowledge_base_ids"] == [refunds["id"], shipping["id"]]
        assert agent.json()["knowledge_base_id"] == refunds["id"]
        legacy = await client.post(
            "/admin/agents",
            json={"slug": "legacy", "name": "Legacy", "knowledge_base_id": shipping["id"]},
            headers=admin,
        )
        assert legacy.json()["knowledge_base_ids"] == [shipping["id"]]
        unknown = await client.post(
            "/admin/agents",
            json={"slug": "ghost", "name": "Ghost", "knowledge_base_ids": [str(uuid.uuid4())]},
            headers=admin,
        )
        assert unknown.status_code == 422

        detail = (await client.get(f"/admin/knowledge/bases/{refunds['id']}", headers=admin)).json()
        assert [(item["name"], item["kind"]) for item in detail["used_by"]] == [("Helper", "agent")]

        team = await client.post(
            "/admin/teams",
            json={
                "slug": "desk",
                "name": "Desk",
                "member_config_ids": [agent.json()["id"]],
                "settings": {"knowledge_base_ids": [shipping["id"]]},
            },
            headers=admin,
        )
        assert team.status_code == 201, team.text
        bad_team = await client.post(
            "/admin/teams",
            json={
                "slug": "desk2",
                "name": "Desk 2",
                "member_config_ids": [agent.json()["id"]],
                "settings": {"knowledge_base_ids": [str(uuid.uuid4())]},
            },
            headers=admin,
        )
        assert bad_team.status_code == 422
        detail = (
            await client.get(f"/admin/knowledge/bases/{shipping['id']}", headers=admin)
        ).json()
        assert {(item["name"], item["kind"]) for item in detail["used_by"]} == {
            ("Helper", "agent"),
            ("Legacy", "agent"),
            ("Desk", "team"),
        }

        cleared = await client.patch(
            f"/admin/agents/{legacy.json()['id']}", json={"knowledge_base_ids": []}, headers=admin
        )
        assert cleared.json()["knowledge_base_ids"] == []

    # The agent's run searches both bases, by keywords without an embedding key.
    from app.agent_runtime.factory import AgentFactoryService

    async with kb_env["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        factory = AgentFactoryService(session, ctx, allowed_hosts=set())
        retrieve = await factory._knowledge_retriever(  # noqa: SLF001
            [uuid.UUID(refunds["id"]), uuid.UUID(shipping["id"])]
        )
    refund_docs = await retrieve(query="how many days do refunds take")
    assert "Refunds take five working days" in refund_docs[0]["content"]
    ship_docs = await retrieve(query="when do parcels ship")
    assert "Parcels ship within two days" in ship_docs[0]["content"]
    assert {doc["meta_data"]["knowledge_base_id"] for doc in refund_docs + ship_docs} == {
        refunds["id"],
        shipping["id"],
    }

    async with kb_env["factory"]() as session:
        chunks = (await session.scalars(select(KnowledgeChunk))).all()
        assert chunks and all(chunk.embedding is None for chunk in chunks)
