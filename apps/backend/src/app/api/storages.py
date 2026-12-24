"""Storages (`/admin/storages`): workspace databases of tables and JSON records.

Admins create storages, shape their tables (schemaless or schemafull, fields,
indexes), browse and edit records, and run queries in the Storages language.
Agents and teams use the storages their settings attach (app.storages.tools).
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.actor_labels import label_for, resolve_actor_labels
from app.auth.dependencies import require_roles
from app.db.models import (
    AgentConfig,
    Role,
    Storage,
    StorageRecord,
    StorageTable,
    TeamConfig,
    ToolDefinition,
)
from app.db.session import tenant_session
from app.storages.engine import Engine, record_id
from app.storages.language import MAX_QUERY_CHARS, QueryError
from app.storages.schema import MISSING, check_key, check_table_name, merge
from app.storages.service import (
    DEFAULT_QUOTA_MB,
    MAX_QUOTA_MB,
    StorageProblem,
    StorageRepository,
    used_by,
)
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/storages", tags=["admin-storages"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session)]
SchemaMode = Literal["schemaless", "schemafull"]


# ---- shapes ---------------------------------------------------------------------------------


class StorageOut(BaseModel):
    id: uuid.UUID
    name: str
    display_name: str
    description: str
    schema_mode: str
    quota_mb: int
    active: bool
    used_bytes: int
    table_count: int
    record_count: int
    created_by: str
    created_at: datetime
    updated_at: datetime


class UsedByOut(BaseModel):
    id: uuid.UUID
    name: str
    kind: str
    write: bool


class TableOut(BaseModel):
    id: uuid.UUID
    name: str
    schema_mode: str
    fields: list[dict[str, Any]]
    indexes: list[dict[str, Any]]
    record_count: int
    used_bytes: int
    created_at: datetime
    updated_at: datetime


class StorageDetailOut(StorageOut):
    tables: list[TableOut]
    used_by: list[UsedByOut]


class StorageOption(BaseModel):
    id: uuid.UUID
    name: str
    display_name: str
    description: str
    active: bool


class StorageIn(BaseModel):
    name: str = Field(min_length=1, max_length=63)
    display_name: str = Field(default="", max_length=120)
    description: str = Field(default="", max_length=2000)
    schema_mode: SchemaMode = "schemaless"
    quota_mb: int = Field(default=DEFAULT_QUOTA_MB, ge=1, le=MAX_QUOTA_MB)


class StorageUpdateIn(BaseModel):
    display_name: str | None = Field(default=None, max_length=120)
    description: str | None = Field(default=None, max_length=2000)
    active: bool | None = None
    schema_mode: SchemaMode | None = None
    quota_mb: int | None = Field(default=None, ge=1, le=MAX_QUOTA_MB)


class QueryIn(BaseModel):
    query: str = Field(min_length=1, max_length=MAX_QUERY_CHARS)
    params: dict[str, Any] = Field(default_factory=dict)


class QueryOut(BaseModel):
    results: list[dict[str, Any]]


class TableIn(BaseModel):
    name: str = Field(min_length=1, max_length=63)
    schema_mode: SchemaMode | None = None


class TableUpdateIn(BaseModel):
    schema_mode: SchemaMode


class FieldIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    type: str = Field(default="any", max_length=100)
    has_default: bool = False
    default: Any = None


class IndexIn(BaseModel):
    name: str = Field(min_length=1, max_length=63)
    fields: list[str] = Field(min_length=1, max_length=5)
    unique: bool = False


class RecordOut(BaseModel):
    id: str
    key: str
    data: dict[str, Any]
    size_bytes: int
    created_by: str
    updated_by: str
    created_at: datetime
    updated_at: datetime


class RecordPage(BaseModel):
    items: list[RecordOut]
    total: int


class RecordIn(BaseModel):
    id: str | None = Field(default=None, max_length=200)
    data: dict[str, Any]


class RecordUpdateIn(BaseModel):
    data: dict[str, Any]
    # replace: the record becomes data; merge: data's fields are added or changed (null removes).
    mode: Literal["replace", "merge"] = "replace"


# ---- helpers --------------------------------------------------------------------------------


def _problem(exc: Exception) -> HTTPException:
    if isinstance(exc, StorageProblem):
        return HTTPException(status_code=exc.status, detail=str(exc))
    return HTTPException(status_code=422, detail=str(exc))


async def _storage(session: AsyncSession, context: TenantContext, storage_id: uuid.UUID) -> Storage:
    storage = await StorageRepository(session, context).get(storage_id)
    if storage is None:
        raise HTTPException(status_code=404, detail="Storage not found")
    return storage


async def _table(engine: Engine, name: str) -> StorageTable:
    try:
        check_table_name(name)
    except QueryError as exc:
        raise HTTPException(status_code=404, detail="Table not found") from exc
    table = await engine.table(name)
    if table is None:
        raise HTTPException(status_code=404, detail="Table not found")
    return table


def _table_out(table: StorageTable) -> TableOut:
    return TableOut(
        id=table.id,
        name=table.name,
        schema_mode=table.schema_mode,
        fields=list(table.fields or []),
        indexes=list(table.indexes or []),
        record_count=table.record_count,
        used_bytes=table.used_bytes,
        created_at=table.created_at,
        updated_at=table.updated_at,
    )


async def _labels(
    session: AsyncSession, context: TenantContext, actors: list[str]
) -> dict[str, str]:
    """People's names, and "Refunds (agent) for Asha" for what agents, teams and tools wrote."""
    people: set[str] = set()
    agents: set[uuid.UUID] = set()
    teams: set[uuid.UUID] = set()
    tools: set[uuid.UUID] = set()
    parsed: dict[str, tuple[str, uuid.UUID, str]] = {}
    for actor in set(actors):
        kind, _, rest = actor.partition(":")
        if kind in {"agent", "team", "tool"} and rest:
            target, _, person = rest.partition("/")
            try:
                target_id = uuid.UUID(target)
            except ValueError:
                continue
            {"agent": agents, "team": teams, "tool": tools}[kind].add(target_id)
            parsed[actor] = (kind, target_id, person)
            if person:
                people.add(person)
        elif actor:
            people.add(actor)
    names: dict[uuid.UUID, str] = {}
    if agents:
        rows = await session.execute(
            select(AgentConfig.id, AgentConfig.name).where(
                AgentConfig.tenant_id == context.tenant_id, AgentConfig.id.in_(agents)
            )
        )
        names.update({row[0]: row[1] for row in rows})
    if teams:
        rows = await session.execute(
            select(TeamConfig.id, TeamConfig.name).where(
                TeamConfig.tenant_id == context.tenant_id, TeamConfig.id.in_(teams)
            )
        )
        names.update({row[0]: row[1] for row in rows})
    if tools:
        rows = await session.execute(
            select(ToolDefinition.id, ToolDefinition.name).where(
                ToolDefinition.tenant_id == context.tenant_id, ToolDefinition.id.in_(tools)
            )
        )
        names.update({row[0]: row[1] for row in rows})
    person_labels = await resolve_actor_labels(session, context, sorted(people))
    out: dict[str, str] = {}
    for actor in set(actors):
        if actor in parsed:
            kind, target_id, person = parsed[actor]
            name = names.get(target_id)
            label = f"{name or 'Deleted ' + kind} ({kind})"
            out[actor] = f"{label} for {label_for(person_labels, person)}" if person else label
        elif actor:
            out[actor] = label_for(person_labels, actor)
    return out


async def _storage_outs(
    session: AsyncSession, context: TenantContext, storages: list[Storage]
) -> list[StorageOut]:
    repo = StorageRepository(session, context)
    counts = await repo.counts([item.id for item in storages])
    labels = await _labels(session, context, [item.created_by for item in storages])
    return [
        StorageOut(
            id=item.id,
            name=item.name,
            display_name=item.display_name or item.name,
            description=item.description,
            schema_mode=item.schema_mode,
            quota_mb=item.quota_mb,
            active=item.active,
            used_bytes=item.used_bytes,
            table_count=counts.get(item.id, (0, 0))[0],
            record_count=counts.get(item.id, (0, 0))[1],
            created_by=labels.get(item.created_by, item.created_by),
            created_at=item.created_at,
            updated_at=item.updated_at,
        )
        for item in storages
    ]


async def _detail(
    session: AsyncSession, context: TenantContext, storage: Storage
) -> StorageDetailOut:
    (base,) = await _storage_outs(session, context, [storage])
    engine = StorageRepository(session, context).engine(storage)
    return StorageDetailOut(
        **base.model_dump(),
        tables=[_table_out(table) for table in await engine.tables()],
        used_by=[UsedByOut(**item) for item in await used_by(session, context, storage.id)],
    )


async def _records(
    session: AsyncSession, context: TenantContext, table: StorageTable, rows: list[StorageRecord]
) -> list[RecordOut]:
    labels = await _labels(
        session, context, [actor for row in rows for actor in (row.created_by, row.updated_by)]
    )
    return [
        RecordOut(
            id=record_id(table.name, row.key),
            key=row.key,
            data=row.data or {},
            size_bytes=row.size_bytes,
            created_by=labels.get(row.created_by, row.created_by),
            updated_by=labels.get(row.updated_by, row.updated_by),
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
        for row in rows
    ]


# ---- storages -------------------------------------------------------------------------------


@router.get("", response_model=list[StorageOut])
async def list_storages(
    context: AdminContext,
    session: TenantSession,
    q: Annotated[str, Query(max_length=200)] = "",
) -> list[StorageOut]:
    return await _storage_outs(
        session, context, await StorageRepository(session, context).search(q)
    )


@router.get("/dropdown", response_model=list[StorageOption])
async def storage_options(context: AdminContext, session: TenantSession) -> list[StorageOption]:
    """Storages to pick from when attaching them to an agent or team."""
    return [
        StorageOption(
            id=item.id,
            name=item.name,
            display_name=item.display_name or item.name,
            description=item.description,
            active=item.active,
        )
        for item in await StorageRepository(session, context).search()
    ]


@router.post("", response_model=StorageDetailOut, status_code=201)
async def create_storage(
    body: StorageIn, context: AdminContext, session: TenantSession
) -> StorageDetailOut:
    try:
        storage = await StorageRepository(session, context).create(
            name=body.name,
            display_name=body.display_name,
            description=body.description,
            schema_mode=body.schema_mode,
            quota_mb=body.quota_mb,
        )
    except StorageProblem as exc:
        raise _problem(exc) from exc
    return await _detail(session, context, storage)


@router.get("/{storage_id}", response_model=StorageDetailOut)
async def get_storage(
    storage_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> StorageDetailOut:
    return await _detail(session, context, await _storage(session, context, storage_id))


@router.patch("/{storage_id}", response_model=StorageDetailOut)
async def update_storage(
    storage_id: uuid.UUID, body: StorageUpdateIn, context: AdminContext, session: TenantSession
) -> StorageDetailOut:
    storage = await _storage(session, context, storage_id)
    try:
        await StorageRepository(session, context).update(
            storage,
            display_name=body.display_name,
            description=body.description,
            active=body.active,
            schema_mode=body.schema_mode,
            quota_mb=body.quota_mb,
        )
    except StorageProblem as exc:
        raise _problem(exc) from exc
    return await _detail(session, context, storage)


@router.delete("/{storage_id}", status_code=204)
async def delete_storage(
    storage_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    storage = await _storage(session, context, storage_id)
    await StorageRepository(session, context).delete(storage)
    return Response(status_code=204)


@router.post("/{storage_id}/query", response_model=QueryOut)
async def run_query(
    storage_id: uuid.UUID, body: QueryIn, context: AdminContext, session: TenantSession
) -> QueryOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    try:
        results = await repo.engine(storage).run(body.query, body.params)
    except QueryError as exc:
        raise _problem(exc) from exc
    kinds = sorted({item["kind"] for item in results})
    if any(kind != "select" and kind != "info" for kind in kinds):
        # Only queries that change something are audited; never the query text or values.
        repo.audit(
            "storage.query",
            str(storage.id),
            {"statements": len(results), "kinds": kinds},
        )
    return QueryOut(results=results)


# ---- tables ---------------------------------------------------------------------------------


@router.get("/{storage_id}/tables", response_model=list[TableOut])
async def list_tables(
    storage_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[TableOut]:
    storage = await _storage(session, context, storage_id)
    engine = StorageRepository(session, context).engine(storage)
    return [_table_out(table) for table in await engine.tables()]


@router.post("/{storage_id}/tables", response_model=TableOut, status_code=201)
async def create_table(
    storage_id: uuid.UUID, body: TableIn, context: AdminContext, session: TenantSession
) -> TableOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    try:
        if await engine.table(check_table_name(body.name)) is not None:
            raise StorageProblem(f"There is already a table {body.name}.", 409)
        table = await engine.define_table(body.name, body.schema_mode)
    except (QueryError, StorageProblem) as exc:
        raise _problem(exc) from exc
    repo.audit(
        "storage.table.create", str(storage.id), {"table": table.name, "mode": table.schema_mode}
    )
    return _table_out(table)


@router.get("/{storage_id}/tables/{table_name}", response_model=TableOut)
async def get_table(
    storage_id: uuid.UUID, table_name: str, context: AdminContext, session: TenantSession
) -> TableOut:
    storage = await _storage(session, context, storage_id)
    engine = StorageRepository(session, context).engine(storage)
    return _table_out(await _table(engine, table_name))


@router.patch("/{storage_id}/tables/{table_name}", response_model=TableOut)
async def update_table(
    storage_id: uuid.UUID,
    table_name: str,
    body: TableUpdateIn,
    context: AdminContext,
    session: TenantSession,
) -> TableOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    await _table(engine, table_name)
    table = await engine.define_table(table_name, body.schema_mode)
    repo.audit(
        "storage.table.update", str(storage.id), {"table": table.name, "mode": table.schema_mode}
    )
    return _table_out(table)


@router.delete("/{storage_id}/tables/{table_name}", status_code=204)
async def delete_table(
    storage_id: uuid.UUID, table_name: str, context: AdminContext, session: TenantSession
) -> Response:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    table = await _table(engine, table_name)
    records = table.record_count
    await engine.remove_table(table_name)
    repo.audit("storage.table.delete", str(storage.id), {"table": table_name, "records": records})
    return Response(status_code=204)


@router.post("/{storage_id}/tables/{table_name}/fields", response_model=TableOut)
async def define_field(
    storage_id: uuid.UUID,
    table_name: str,
    body: FieldIn,
    context: AdminContext,
    session: TenantSession,
) -> TableOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    await _table(engine, table_name)
    try:
        table = await engine.define_field(
            table_name, body.name, body.type, body.default if body.has_default else MISSING
        )
    except QueryError as exc:
        raise _problem(exc) from exc
    repo.audit(
        "storage.field.define",
        str(storage.id),
        {"table": table_name, "field": body.name, "type": body.type},
    )
    return _table_out(table)


@router.delete("/{storage_id}/tables/{table_name}/fields/{field_name}", response_model=TableOut)
async def remove_field(
    storage_id: uuid.UUID,
    table_name: str,
    field_name: str,
    context: AdminContext,
    session: TenantSession,
) -> TableOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    await _table(engine, table_name)
    try:
        table = await engine.remove_field(table_name, field_name)
    except QueryError as exc:
        raise _problem(exc) from exc
    repo.audit("storage.field.remove", str(storage.id), {"table": table_name, "field": field_name})
    return _table_out(table)


@router.post("/{storage_id}/tables/{table_name}/indexes", response_model=TableOut)
async def define_index(
    storage_id: uuid.UUID,
    table_name: str,
    body: IndexIn,
    context: AdminContext,
    session: TenantSession,
) -> TableOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    await _table(engine, table_name)
    try:
        table = await engine.define_index(table_name, body.name, body.fields, body.unique)
    except QueryError as exc:
        raise _problem(exc) from exc
    repo.audit(
        "storage.index.define",
        str(storage.id),
        {"table": table_name, "index": body.name, "unique": body.unique},
    )
    return _table_out(table)


@router.delete("/{storage_id}/tables/{table_name}/indexes/{index_name}", response_model=TableOut)
async def remove_index(
    storage_id: uuid.UUID,
    table_name: str,
    index_name: str,
    context: AdminContext,
    session: TenantSession,
) -> TableOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    await _table(engine, table_name)
    try:
        table = await engine.remove_index(table_name, index_name)
    except QueryError as exc:
        raise _problem(exc) from exc
    repo.audit("storage.index.remove", str(storage.id), {"table": table_name, "index": index_name})
    return _table_out(table)


# ---- records --------------------------------------------------------------------------------


@router.get("/{storage_id}/tables/{table_name}/records", response_model=RecordPage)
async def list_records(
    storage_id: uuid.UUID,
    table_name: str,
    context: AdminContext,
    session: TenantSession,
    limit: Annotated[int, Query(ge=1, le=200)] = 25,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> RecordPage:
    storage = await _storage(session, context, storage_id)
    engine = StorageRepository(session, context).engine(storage)
    table = await _table(engine, table_name)
    rows, total = await engine.page(table, limit=limit, offset=offset)
    return RecordPage(items=await _records(session, context, table, rows), total=total)


@router.post("/{storage_id}/tables/{table_name}/records", response_model=RecordOut, status_code=201)
async def create_record(
    storage_id: uuid.UUID,
    table_name: str,
    body: RecordIn,
    context: AdminContext,
    session: TenantSession,
) -> RecordOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    table = await _table(engine, table_name)
    try:
        key = body.id.strip() if body.id and body.id.strip() else None
        if key and key.startswith(f"{table.name}:"):
            key = key[len(table.name) + 1 :]
        out = await engine.create(table_name, check_key(key) if key else None, dict(body.data))
    except QueryError as exc:
        status = 409 if "already exists" in str(exc) else 422
        raise HTTPException(status_code=status, detail=str(exc)) from exc
    key = str(out["id"]).split(":", 1)[1]
    repo.audit("storage.record.create", str(storage.id), {"table": table_name, "id": key})
    row = await engine.record(table, key)
    assert row is not None
    (result,) = await _records(session, context, table, [row])
    return result


async def _record(engine: Engine, table: StorageTable, key: str) -> StorageRecord:
    try:
        check_key(key)
    except QueryError as exc:
        raise HTTPException(status_code=404, detail="Record not found") from exc
    row = await engine.record(table, key)
    if row is None:
        raise HTTPException(status_code=404, detail="Record not found")
    return row


@router.get("/{storage_id}/tables/{table_name}/records/{key}", response_model=RecordOut)
async def get_record(
    storage_id: uuid.UUID,
    table_name: str,
    key: str,
    context: AdminContext,
    session: TenantSession,
) -> RecordOut:
    storage = await _storage(session, context, storage_id)
    engine = StorageRepository(session, context).engine(storage)
    table = await _table(engine, table_name)
    (result,) = await _records(session, context, table, [await _record(engine, table, key)])
    return result


@router.put("/{storage_id}/tables/{table_name}/records/{key}", response_model=RecordOut)
async def update_record(
    storage_id: uuid.UUID,
    table_name: str,
    key: str,
    body: RecordUpdateIn,
    context: AdminContext,
    session: TenantSession,
) -> RecordOut:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    table = await _table(engine, table_name)
    row = await _record(engine, table, key)
    data = merge(dict(row.data or {}), body.data) if body.mode == "merge" else dict(body.data)
    try:
        await engine.save(table, row, data)
    except QueryError as exc:
        raise _problem(exc) from exc
    repo.audit("storage.record.update", str(storage.id), {"table": table_name, "id": key})
    (result,) = await _records(session, context, table, [row])
    return result


@router.delete("/{storage_id}/tables/{table_name}/records/{key}", status_code=204)
async def delete_record(
    storage_id: uuid.UUID,
    table_name: str,
    key: str,
    context: AdminContext,
    session: TenantSession,
) -> Response:
    storage = await _storage(session, context, storage_id)
    repo = StorageRepository(session, context)
    engine = repo.engine(storage)
    table = await _table(engine, table_name)
    await _record(engine, table, key)
    await engine.delete_record(table_name, key)
    repo.audit("storage.record.delete", str(storage.id), {"table": table_name, "id": key})
    return Response(status_code=204)
