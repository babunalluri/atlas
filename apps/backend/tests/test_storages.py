"""Storages: the language, the engine, the admin API, agent tools and Python tools' storage."""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.agent_runtime.factory import AgentFactoryService, RuntimeRequest
from app.db.models import (
    AuditEvent,
    Role,
    Storage,
    StorageRecord,
    StorageTable,
    Tenant,
)
from app.db.repositories import AgentRepository
from app.main import app
from app.storages import language as lang
from app.storages.engine import Engine
from app.storages.language import QueryError, parse
from app.storages.service import StorageRepository
from app.storages.tools import (
    TOOL_ACCESS_KEY,
    StorageAccess,
    StorageUnavailable,
    access_for,
    build,
    tool_access,
)
from app.tenancy.context import TenantContext

OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _ctx(tenant_id, user_id="admin-1", role=Role.tenant_admin) -> TenantContext:
    return TenantContext(tenant_id, user_id, role, "org_demo_acme")


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def _storage(session, tenant_id, name="crm", **extra) -> Storage:
    values = {
        "display_name": name.upper(),
        "description": "",
        "schema_mode": "schemaless",
        "quota_mb": 100,
    } | extra
    return await StorageRepository(session, _ctx(tenant_id)).create(name=name, **values)


async def _run(session, storage, query, params=None, **kwargs):
    return await Engine(session, storage, actor="admin-1", **kwargs).run(query, params or {})


async def _one(session, storage, query, params=None, **kwargs):
    (result,) = await _run(session, storage, query, params, **kwargs)
    return result["result"]


async def _sizes_add_up(session, storage):
    total = await session.scalar(
        select(func.coalesce(func.sum(StorageRecord.size_bytes), 0)).where(
            StorageRecord.storage_id == storage.id
        )
    )
    tables = await session.scalar(
        select(func.coalesce(func.sum(StorageTable.used_bytes), 0)).where(
            StorageTable.storage_id == storage.id
        )
    )
    fresh = await session.scalar(select(Storage.used_bytes).where(Storage.id == storage.id))
    assert int(total) == int(tables) == int(fresh) == storage.used_bytes


# ---- the language ---------------------------------------------------------------------------


def test_parser_reads_the_statements():
    statements = parse(
        """
        -- comments are fine
        SELECT name, addr.city AS city FROM leads
          WHERE (score >= $min AND tags CONTAINS 'vip') OR NOT name ~ "ra"
          ORDER BY score DESC, name LIMIT 5 START 10;
        SELECT count() FROM leads GROUP ALL;
        CREATE leads:l1 CONTENT {name: 'Asha', "score": -3.5, ok: true, gone: NONE};
        UPDATE leads SET score += 1, tags -= 'old' WHERE id = 'leads:l1';
        UPSERT leads:l2 MERGE {name: 'Ravi'};
        DELETE FROM leads:l1;
        DEFINE TABLE people SCHEMAFULL;
        DEFINE FIELD tags ON TABLE people TYPE option<array<string>> DEFAULT [];
        DEFINE INDEX by_email ON people FIELDS email UNIQUE;
        REMOVE INDEX by_email ON people;
        INFO FOR TABLE people
        """,
        {"min": 50},
    )
    select_one, count, create, update, upsert, delete, table, field, index, remove, info = (
        statements
    )
    assert isinstance(select_one, lang.Select)
    assert select_one.fields == [(("name",), "name"), (("addr", "city"), "city")]
    assert select_one.order == [(("score",), True), (("name",), False)]
    assert (select_one.limit, select_one.start) == (5, 10)
    assert isinstance(select_one.where, lang.Or)
    assert select_one.where.items[0] == lang.And(
        (lang.Cmp(("score",), "ge", 50), lang.Cmp(("tags",), "contains", "vip"))
    )
    assert count.count == "count"
    assert (create.key, create.content) == (
        "l1",
        {"name": "Asha", "score": -3.5, "ok": True, "gone": None},
    )
    assert [a.op for a in update.sets] == ["+=", "-="]
    assert upsert.upsert and upsert.mode == "merge"
    assert (delete.table, delete.key) == ("leads", "l1")
    assert table.mode == "schemafull"
    assert (field.type, field.default) == ("option<array<string>>", [])
    assert index.unique and index.fields == [("email",)]
    assert (remove.what, remove.name) == ("index", "by_email")
    assert info.table == "people"


@pytest.mark.parametrize(
    ("query", "problem"),
    [
        ("DROP TABLE leads", "Expected SELECT"),
        ("SELECT * FROM leads WHERE score > $min", "$min has no value"),
        ("SELECT * FROM leads; pg_sleep(10)", "Expected SELECT"),
        ("CREATE leads:'bad id!' SET a = 1", "Record ids"),
        ("SELECT * FROM leads WHERE tags IN 'vip'", "needs a list"),
        ("SELECT * FROM leads WHERE ok > true", "compare numbers"),
        ("SELECT * FROM leads WHERE name = 'x' extra", "; or the end"),
        ("DEFINE FIELD a ON t TYPE money", "Unknown type"),
        ("SELECT * FROM leads WHERE a = time::sleep()", "Unknown function"),
        ("", "empty"),
    ],
)
def test_parser_refuses_what_it_doesnt_know(query, problem):
    with pytest.raises(QueryError, match=problem.replace("$", r"\$")):
        parse(query)


def test_query_text_never_becomes_sql():
    """Names are validated identifiers; values only ever travel as parameters."""
    with pytest.raises(QueryError):
        parse("SELECT * FROM `leads; DROP TABLE storages`")
    (statement,) = parse("SELECT * FROM leads WHERE name = $n", {"n": "x'); DROP TABLE t; --"})
    assert statement.where == lang.Cmp(("name",), "eq", "x'); DROP TABLE t; --")


# ---- the engine -----------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_records_filters_and_updates(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        storage = await _storage(session, tenant_id)
        await _run(
            session,
            storage,
            """
            CREATE leads:l1 CONTENT {name: 'Asha', score: 82, tags: ['vip', 'pune'],
                                     addr: {city: 'Pune'}};
            INSERT INTO leads [{id: 'l2', name: 'Ravi', score: 40, tags: []},
                               {id: 'leads:l3', name: 'Mira', score: 70.5, active: true}];
            """,
        )
        names = await _one(
            session, storage, "SELECT VALUE name FROM leads WHERE score > 50 ORDER BY score DESC"
        )
        assert names == ["Asha", "Mira"]
        assert await _one(session, storage, "SELECT name FROM leads WHERE tags CONTAINS 'vip'") == [
            {"name": "Asha"}
        ]
        assert await _one(session, storage, "SELECT VALUE id FROM leads WHERE name ~ 'RA'") == [
            "leads:l2",
            "leads:l3",
        ]
        assert await _one(
            session, storage, "SELECT count() AS n FROM leads WHERE addr.city = 'Pune'"
        ) == [{"n": 1}]
        assert await _one(
            session, storage, "SELECT VALUE name FROM leads WHERE addr IS NONE ORDER BY name"
        ) == ["Mira", "Ravi"]
        assert await _one(
            session, storage, "SELECT VALUE name FROM leads WHERE score IN [40, 82] AND id != 'l2'"
        ) == ["Asha"]
        # Types matter: the number 82 isn't the text '82'.
        assert await _one(session, storage, "SELECT * FROM leads WHERE score = '82'") == []
        assert await _one(
            session, storage, "SELECT VALUE name FROM leads ORDER BY name LIMIT 1 START 1"
        ) == ["Mira"]
        # One record by its id, as in SurrealQL.
        assert await _one(session, storage, "SELECT VALUE name FROM leads:l2") == ["Ravi"]
        assert await _one(session, storage, "SELECT count() FROM leads:nope") == [{"count": 0}]

        (updated,) = await _one(session, storage, "UPDATE leads:l2 SET score += 5, tags += 'new'")
        assert updated == {"id": "leads:l2", "name": "Ravi", "score": 45, "tags": ["new"]}
        merged = await _one(session, storage, "UPDATE leads MERGE {seen: true} WHERE score >= 45")
        assert {row["id"] for row in merged} == {"leads:l1", "leads:l2", "leads:l3"}
        (replaced,) = await _one(session, storage, "UPDATE leads:l3 CONTENT {name: 'Mira K'}")
        assert replaced == {"id": "leads:l3", "name": "Mira K"}
        (upserted,) = await _one(session, storage, "UPSERT leads:l9 SET name = 'Zed'")
        assert upserted["id"] == "leads:l9"
        results = await _run(session, storage, "DELETE leads WHERE name = 'Zed'; DELETE leads:l1")
        assert [item["count"] for item in results] == [1, 1]
        with pytest.raises(QueryError, match="already exists"):
            await _run(session, storage, "CREATE leads:l2 SET name = 'again'")
        with pytest.raises(QueryError, match="can't be changed"):
            await _run(session, storage, "UPDATE leads:l2 MERGE {id: 'other'}")
        # Nothing at all: SELECT on a table that doesn't exist yet.
        assert await _one(session, storage, "SELECT * FROM nothing_here") == []
        await _sizes_add_up(session, storage)


@pytest.mark.asyncio
async def test_schemafull_tables_and_unique_indexes(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        strict = await _storage(session, tenant_id, "hr", schema_mode="schemafull")
        with pytest.raises(QueryError, match="define the table first"):
            await _run(session, strict, "CREATE people SET name = 'Asha'")
        await _run(
            session,
            strict,
            """
            DEFINE TABLE people;
            DEFINE FIELD name ON people TYPE string;
            DEFINE FIELD age ON people TYPE option<int>;
            DEFINE FIELD tags ON people TYPE array<string> DEFAULT [];
            DEFINE FIELD addr ON people TYPE option<object>;
            DEFINE FIELD joined ON people TYPE option<datetime>;
            DEFINE INDEX by_name ON people FIELDS name UNIQUE;
            """,
        )
        (asha,) = await _one(
            session, strict, "CREATE people:p1 SET name = 'Asha', addr = {city: 'Pune'}"
        )
        assert asha["tags"] == []  # the default
        for query, problem in [
            ("CREATE people SET age = 3", "people.name is required"),
            ("CREATE people SET name = 7", "people.name must be text"),
            ("CREATE people SET name = 'x', age = 1.5", "age must be a whole number"),
            ("CREATE people SET name = 'x', salary = 10", "has no field salary"),
            ("CREATE people SET name = 'x', joined = 'yesterday'", "date and time"),
            ("CREATE people SET name = 'Asha'", "unique index by_name"),
        ]:
            with pytest.raises(QueryError, match=problem):
                await _run(session, strict, query)
        await _run(session, strict, "CREATE people:p2 SET name = 'Ravi'")
        with pytest.raises(QueryError, match="unique index by_name"):
            await _run(session, strict, "UPDATE people:p2 SET name = 'Asha'")
        with pytest.raises(QueryError, match="remove the index first"):
            await _run(session, strict, "REMOVE FIELD name ON people")

        loose = await _storage(session, tenant_id, "notes")
        await _run(
            session, loose, "CREATE memo SET email = 'a@x.io'; CREATE memo SET email = 'a@x.io'"
        )
        with pytest.raises(QueryError, match="can't be unique yet"):
            await _run(session, loose, "DEFINE INDEX by_email ON memo FIELDS email UNIQUE")
        # Schemaless tables still check the fields they define.
        await _run(session, loose, "DEFINE FIELD total ON memo TYPE option<number>")
        with pytest.raises(QueryError, match="memo.total must be a number"):
            await _run(session, loose, "CREATE memo SET total = 'lots'")
        # Several statements: the failing one is named.
        with pytest.raises(QueryError, match=r"Statement 2 \(create\)"):
            await _run(session, loose, "SELECT * FROM memo; CREATE memo SET total = 'x'")


@pytest.mark.asyncio
async def test_quota_and_removing_tables(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        storage = await _storage(session, tenant_id, "tiny", quota_mb=1)
        blob = "x" * 300_000
        for _ in range(3):
            await _run(session, storage, "CREATE files SET body = $b", {"b": blob})
        before = storage.used_bytes
        with pytest.raises(QueryError, match="is full"):
            await _run(session, storage, "CREATE files SET body = $b", {"b": blob})
        assert storage.used_bytes == before
        with pytest.raises(QueryError, match="at most 1 MB"):
            await _run(session, storage, "CREATE files SET body = $b", {"b": "y" * 1_100_000})
        await _run(session, storage, "DELETE files WHERE body ~ 'x' AND id != 'nope'")
        assert storage.used_bytes == 0
        await _run(session, storage, "CREATE files SET body = 'small'; CREATE other SET a = 1")
        await _run(session, storage, "REMOVE TABLE files")
        info = await _one(session, storage, "INFO FOR DB")
        assert list(info[0]["tables"]) == ["other"]
        await _sizes_add_up(session, storage)


# ---- the admin API --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_admin_api(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    headers = _headers(tenant_id)
    async with _client() as client:
        bad = await client.post("/admin/storages", json={"name": "Has Spaces"}, headers=headers)
        assert bad.status_code == 422 and "lowercase" in bad.json()["detail"]
        created = await client.post(
            "/admin/storages",
            json={"name": "crm", "display_name": "CRM", "description": "Leads", "quota_mb": 50},
            headers=headers,
        )
        assert created.status_code == 201, created.text
        storage = created.json()
        assert (storage["schema_mode"], storage["quota_mb"], storage["active"]) == (
            "schemaless",
            50,
            True,
        )
        sid = storage["id"]
        dup = await client.post("/admin/storages", json={"name": "crm"}, headers=headers)
        assert dup.status_code == 409

        table = await client.post(
            f"/admin/storages/{sid}/tables",
            json={"name": "leads", "schema_mode": "schemafull"},
            headers=headers,
        )
        assert table.status_code == 201
        field = await client.post(
            f"/admin/storages/{sid}/tables/leads/fields",
            json={"name": "name", "type": "string"},
            headers=headers,
        )
        assert field.json()["fields"] == [{"name": "name", "type": "string"}]
        await client.post(
            f"/admin/storages/{sid}/tables/leads/fields",
            json={"name": "score", "type": "option<number>", "has_default": True, "default": 0},
            headers=headers,
        )
        index = await client.post(
            f"/admin/storages/{sid}/tables/leads/indexes",
            json={"name": "by_name", "fields": ["name"], "unique": True},
            headers=headers,
        )
        assert index.status_code == 200

        record = await client.post(
            f"/admin/storages/{sid}/tables/leads/records",
            json={"id": "l1", "data": {"name": "Asha"}},
            headers=headers,
        )
        assert record.status_code == 201, record.text
        assert record.json()["data"] == {"name": "Asha", "score": 0}
        assert record.json()["created_by"] == "admin-1"
        clash = await client.post(
            f"/admin/storages/{sid}/tables/leads/records",
            json={"id": "l1", "data": {"name": "Other"}},
            headers=headers,
        )
        assert clash.status_code == 409
        refused = await client.post(
            f"/admin/storages/{sid}/tables/leads/records",
            json={"data": {"name": "X", "extra": 1}},
            headers=headers,
        )
        assert refused.status_code == 422 and "no field extra" in refused.json()["detail"]
        merged = await client.put(
            f"/admin/storages/{sid}/tables/leads/records/l1",
            json={"data": {"score": 9}, "mode": "merge"},
            headers=headers,
        )
        assert merged.json()["data"] == {"name": "Asha", "score": 9}

        ran = await client.post(
            f"/admin/storages/{sid}/query",
            json={"query": "SELECT * FROM leads WHERE score > $s", "params": {"s": 5}},
            headers=headers,
        )
        assert ran.status_code == 200
        assert ran.json()["results"][0]["result"] == [
            {"id": "leads:l1", "name": "Asha", "score": 9}
        ]
        broken = await client.post(
            f"/admin/storages/{sid}/query", json={"query": "SELEKT 1"}, headers=headers
        )
        assert broken.status_code == 422 and "Expected SELECT" in broken.json()["detail"]

        page = await client.get(f"/admin/storages/{sid}/tables/leads/records", headers=headers)
        assert page.json()["total"] == 1
        detail = (await client.get(f"/admin/storages/{sid}", headers=headers)).json()
        assert detail["table_count"] == 1 and detail["record_count"] == 1
        assert detail["used_bytes"] > 0 and detail["tables"][0]["name"] == "leads"
        listed = await client.get("/admin/storages", params={"q": "lead"}, headers=headers)
        assert [item["name"] for item in listed.json()] == ["crm"]
        options = await client.get("/admin/storages/dropdown", headers=headers)
        assert options.json()[0]["name"] == "crm"

        lower = await client.patch(
            f"/admin/storages/{sid}", json={"quota_mb": 1, "active": False}, headers=headers
        )
        assert lower.status_code == 200 and lower.json()["active"] is False

        # Members can't reach the admin API; other workspaces can't see the storage.
        member = await client.get(
            "/admin/storages", headers=_headers(tenant_id, "user-1", Role.end_user)
        )
        assert member.status_code == 403
        async with http_db["factory"]() as session:
            session.add(
                Tenant(
                    id=OTHER_TENANT,
                    auth_org_id="org_other",
                    slug="other",
                    name="Other",
                    branding={},
                )
            )
            await session.commit()
        other = await client.get(f"/admin/storages/{sid}", headers=_headers(OTHER_TENANT))
        assert other.status_code == 404
        other_query = await client.post(
            f"/admin/storages/{sid}/query",
            json={"query": "SELECT * FROM leads"},
            headers=_headers(OTHER_TENANT),
        )
        assert other_query.status_code == 404

        gone = await client.delete(
            f"/admin/storages/{sid}/tables/leads/records/l1", headers=headers
        )
        assert gone.status_code == 204
        deleted = await client.delete(f"/admin/storages/{sid}", headers=headers)
        assert deleted.status_code == 204

    async with http_db["factory"]() as session:
        assert await session.scalar(select(func.count()).select_from(StorageRecord)) == 0
        assert await session.scalar(select(func.count()).select_from(StorageTable)) == 0
        actions = set((await session.scalars(select(AuditEvent.action))).all())
    assert {
        "storage.create",
        "storage.table.create",
        "storage.field.define",
        "storage.index.define",
        "storage.record.create",
        "storage.record.update",
        "storage.update",
        "storage.record.delete",
        "storage.delete",
    } <= actions


# ---- agents and teams -----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_agent_storage_tools(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        crm = await _storage(session, tenant_id, "crm", description="Leads")
        await _storage(session, tenant_id, "payroll")
        off = await _storage(session, tenant_id, "archive")
        off.active = False
        await _run(session, crm, "CREATE leads:l1 SET name = 'Asha', score = 82")
        await session.commit()

    ctx = _ctx(tenant_id, "user-1", Role.end_user)
    reader = access_for(
        ctx, enabled=True, scope="all", storage_ids=[], write=False, actor="agent:x/user-1"
    )
    tools = {tool.__name__: tool for tool in build(reader)}
    assert set(tools) == {"list_storages", "query_storage"}
    overview = await tools["list_storages"]()
    assert '"storage": "crm"' in overview and '"payroll"' in overview and "archive" not in overview
    found = await tools["query_storage"](
        "crm", "SELECT VALUE name FROM leads WHERE score > $s", {"s": 50}
    )
    assert found == '["Asha"]'
    assert "read-only" in await tools["query_storage"]("crm", "DELETE leads:l1")
    assert "Only workspace admins" in await tools["query_storage"]("crm", "REMOVE TABLE leads")
    assert "No storage named 'archive'" in await tools["query_storage"](
        "archive", "SELECT * FROM t"
    )

    picked = StorageAccess(
        tenant_id=tenant_id,
        scope="selected",
        storage_ids=[crm.id],
        write=True,
        actor="agent:x/user-1",
    )
    tools = {tool.__name__: tool for tool in build(picked)}
    assert "Storages you can use: crm." in await tools["query_storage"](
        "payroll", "SELECT * FROM pay"
    )
    assert "Say which records" in await tools["query_storage"]("crm", "DELETE leads")
    saved = await tools["save_record"]("crm", "leads", {"name": "Ravi"}, "l2")
    assert '"id": "leads:l2"' in saved
    updated = await tools["save_record"]("crm", "leads", {"score": 99}, "leads:l2")
    assert '"name": "Ravi"' in updated and '"score": 99' in updated
    assert await tools["delete_record"]("crm", "leads", "l2") == '{"deleted": true}'
    async with http_db["factory"]() as session:
        row = await session.scalar(select(StorageRecord).where(StorageRecord.key == "l1"))
        assert row.created_by == "admin-1"
    assert (
        access_for(ctx, enabled=False, scope="all", storage_ids=[], write=True, actor="a") is None
    )


@pytest.mark.asyncio
async def test_agent_runs_get_storage_tools_only_when_on(session, monkeypatch):
    tenant_id = uuid.UUID("11111111-1111-1111-1111-111111111111")
    admin = _ctx(tenant_id)
    session.info["tenant_id"] = tenant_id
    await _storage(session, tenant_id, "crm")
    repo = AgentRepository(session, admin)
    config = await repo.create_config(slug="helper", name="Helper")
    version = await repo.create_draft(
        config_id=config.id, instructions="Help.", model_id="openai:gpt-4.1-mini", temperature=0
    )
    await repo.publish(version.id)

    class FakeAgent:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.id = kwargs["id"]

    monkeypatch.setattr("app.agent_runtime.factory.Agent", FakeAgent)
    monkeypatch.setattr("app.agent_runtime.factory.OpenAIChat", lambda **kw: SimpleNamespace(**kw))

    async def run():
        factory = AgentFactoryService(
            session, _ctx(tenant_id, "user-1", Role.end_user), allowed_hosts=set()
        )
        return await factory.create(
            RuntimeRequest(version_id=version.id, session_id="s", preview=False, pin_session=False)
        )

    agent = await run()
    assert not [
        tool for tool in agent.kwargs["tools"] if getattr(tool, "__name__", "") == "query_storage"
    ]
    version.settings = {**(version.settings or {}), "storage": True, "storage_write": True}
    await session.flush()
    agent = await run()
    names = {getattr(tool, "__name__", "") for tool in agent.kwargs["tools"]}
    assert {"list_storages", "query_storage", "save_record", "delete_record"} <= names
    assert "read and write records in these storages: crm" in agent.kwargs["additional_context"]


@pytest.mark.asyncio
async def test_settings_refuse_another_workspaces_storage(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        session.add(
            Tenant(
                id=OTHER_TENANT, auth_org_id="org_other", slug="other", name="Other", branding={}
            )
        )
        await session.commit()
        foreign = await _storage(session, OTHER_TENANT, "theirs")
        await session.commit()
    async with _client() as client:
        created = await client.post(
            "/admin/agents",
            json={
                "slug": "helper",
                "name": "Helper",
                "instructions": "Help.",
                "model_id": "openai:gpt-4.1-mini",
                "settings": {
                    "storage": True,
                    "storage_scope": "selected",
                    "storage_ids": [str(foreign.id)],
                },
            },
            headers=_headers(tenant_id),
        )
        assert created.status_code == 422 and created.json()["detail"] == "Storage not found"


# ---- Python tools: self.storage -------------------------------------------------------------


def test_tool_storage_access_defaults_and_settings():
    tenant_id = uuid.uuid4()
    default = tool_access({}, tenant_id=tenant_id, actor="tool:t/u")
    assert default is not None and (default.scope, default.write) == ("all", False)
    assert (
        tool_access({TOOL_ACCESS_KEY: {"access": "none"}}, tenant_id=tenant_id, actor="a") is None
    )
    writer = tool_access(
        {
            TOOL_ACCESS_KEY: {
                "access": "write",
                "scope": "selected",
                "storage_ids": [str(tenant_id)],
            }
        },
        tenant_id=tenant_id,
        actor="a",
    )
    assert writer.write and writer.storage_ids == [tenant_id]
    # Unreadable settings fail closed.
    assert (
        tool_access({TOOL_ACCESS_KEY: {"access": "admin"}}, tenant_id=tenant_id, actor="a") is None
    )
    assert StorageAccess.from_dict(writer.to_dict()) == writer


@pytest.mark.asyncio
async def test_sandbox_storage_callback(http_db, monkeypatch):  # noqa: F811
    from app.core.settings import get_settings
    from app.tools.sandbox import orchestrator

    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        crm = await _storage(session, tenant_id, "crm")
        await _run(session, crm, "CREATE leads:l1 SET name = 'Asha'")
        await session.commit()
    token = get_settings().sandbox_internal_token.get_secret_value()
    run_id = str(uuid.uuid4())
    access = StorageAccess(
        tenant_id=tenant_id, scope="all", storage_ids=[], write=False, actor="tool:t/user-1"
    )
    orchestrator._RUN_REQUESTS[run_id] = orchestrator.SandboxRunRequest(
        source_code="", settings={}, capability="", arguments={}, storage=access.to_dict()
    )
    no_access_run = str(uuid.uuid4())
    orchestrator._RUN_REQUESTS[no_access_run] = orchestrator.SandboxRunRequest(
        source_code="", settings={}, capability="", arguments={}
    )
    try:
        async with _client() as client:

            async def call(run, op, **args):
                response = await client.post(
                    f"/internal/sandbox/storage/{run}",
                    json={"op": op, "args": args},
                    headers={"X-Sandbox-Internal-Token": token},
                )
                return response

            unauthorised = await client.post(
                f"/internal/sandbox/storage/{run_id}", json={"op": "list"}
            )
            assert unauthorised.status_code == 401
            assert (await call("not-a-run", "list")).status_code == 404
            got = (await call(run_id, "get", storage="crm", table="leads", id="l1")).json()
            assert got == {"ok": True, "value": {"id": "leads:l1", "name": "Asha"}}
            rows = (
                await call(run_id, "query", storage="crm", query="SELECT VALUE name FROM leads")
            ).json()
            assert rows == {"ok": True, "value": ["Asha"]}
            write = (
                await call(run_id, "save", storage="crm", table="leads", record={"a": 1})
            ).json()
            assert write["ok"] is False and "read-only" in write["error"]
            none = (await call(no_access_run, "list")).json()
            assert none["ok"] is False and "no storage access" in none["error"]
    finally:
        orchestrator._RUN_REQUESTS.pop(run_id, None)
        orchestrator._RUN_REQUESTS.pop(no_access_run, None)


@pytest.mark.asyncio
async def test_tool_settings_refuse_unknown_storages(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    async with _client() as client:
        response = await client.post(
            "/admin/tools",
            json={
                "name": "Lead scorer",
                "slug": "lead-scorer",
                "kind": "tenant_python",
                "config": {
                    "source_code": (
                        "async def score(ctx, name: str):\n"
                        '    """Score a lead."""\n'
                        "    return name\n"
                    ),
                    "dependencies": [],
                    "settings": {
                        TOOL_ACCESS_KEY: {
                            "access": "read",
                            "scope": "selected",
                            "storage_ids": [str(uuid.uuid4())],
                        }
                    },
                },
            },
            headers=_headers(tenant_id),
        )
    assert response.status_code == 422, response.text
    assert response.json()["detail"] == "Storage not found"


def test_storage_unavailable_is_words():
    assert str(StorageUnavailable("No storage named 'x'")) == "No storage named 'x'"


@pytest.mark.asyncio
async def test_direct_tool_calls_carry_the_tools_storage_access(http_db, monkeypatch):  # noqa: F811
    """A Python tool called directly (no agent) gets its own storage access, unseen by its code."""
    from app.tools.sandbox.orchestrator import SandboxRunResult

    calls = []

    async def fake_run(self, request):
        calls.append(request)
        return SandboxRunResult(ok=True, value="done")

    async def fake_resolve(host: str, port: int) -> set[str]:
        return {"93.184.216.34"}

    monkeypatch.setattr("app.tools.sandbox.orchestrator.SandboxOrchestrator.run", fake_run)
    monkeypatch.setattr("app.tools.registry._resolve", fake_resolve)
    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        crm = await _storage(session, tenant_id, "crm")
        await session.commit()
    source = 'async def score(ctx, name: str):\n    """Score a lead."""\n    return name\n'
    admin = _headers(tenant_id)
    async with _client() as client:
        created = await client.post(
            "/admin/tools",
            json={
                "name": "Lead scorer",
                "slug": "lead-scorer",
                "kind": "tenant_python",
                "config": {
                    "source_code": source,
                    "dependencies": [],
                    "settings": {
                        "region": "in",
                        TOOL_ACCESS_KEY: {
                            "access": "write",
                            "scope": "selected",
                            "storage_ids": [str(crm.id)],
                        },
                    },
                },
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        tool_id = created.json()["id"]
        assert (
            await client.post(f"/admin/tools/{tool_id}/publish", headers=admin)
        ).status_code == 200
        ran = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "score", "arguments": {"name": "Asha"}},
            headers=admin,
        )
        assert ran.status_code == 200 and ran.json()["ok"], ran.text
    (request,) = calls
    assert request.storage == {
        "tenant_id": str(tenant_id),
        "scope": "selected",
        "storage_ids": [str(crm.id)],
        "write": True,
        "actor": f"tool:{tool_id}/admin-1",
    }
    assert TOOL_ACCESS_KEY not in request.settings and request.settings.get("region") == "in"


async def test_caps_are_counted_under_a_lock(http_db, monkeypatch):  # noqa: F811
    """Two requests at once must not both count under a cap and both add (Postgres
    holds a transaction lock across the count and the insert)."""
    from app.storages import engine as engine_mod
    from app.storages import service as service_mod

    taken: list[str] = []
    real = engine_mod.hold_cap_lock

    async def spy(session, key):
        taken.append(key)
        return await real(session, key)

    monkeypatch.setattr(service_mod, "hold_cap_lock", spy)
    monkeypatch.setattr(engine_mod, "hold_cap_lock", spy)
    tenant_id = http_db["tenant_id"]
    async with http_db["factory"]() as session:
        storage = await _storage(session, tenant_id, "locked")
        await _run(session, storage, "CREATE notes SET a = 1")
        # SQLite runs one writer at a time: nothing to take there.
        assert await real(session, "x") is False
    assert taken == [f"storages:{tenant_id}", f"storage-tables:{storage.id}"]
