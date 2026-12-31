"""Runs Storages statements against one storage's tables and records.

Every statement becomes parameterised SQL over ``storage_records`` limited to
this workspace (RLS) and this storage; query text never reaches the database.
Records are JSON documents: JSONB on Postgres (filters use ``@>``, ``#>`` and
the GIN index), JSON text on SQLite (``json_extract``), so tests run anywhere.

Writes keep ``used_bytes`` and ``record_count`` up to date and refuse what
would go over the storage's quota, atomically, so two writers can't both
squeeze past it.
"""

from __future__ import annotations

import json
import time
import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import (
    ARRAY,
    Boolean,
    ColumnElement,
    Text,
    and_,
    cast,
    delete,
    exists,
    false,
    func,
    literal,
    not_,
    or_,
    select,
    text,
    true,
    type_coerce,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from app.db.models import Storage, StorageRecord, StorageTable
from app.storages import language as lang
from app.storages.language import QueryError
from app.storages.schema import (
    MAX_FIELDS,
    MAX_INDEX_FIELDS,
    MAX_INDEXES,
    MAX_RECORD_BYTES,
    MISSING,
    apply_schema,
    apply_sets,
    check_key,
    check_path,
    check_table_name,
    check_type_name,
    dotted,
    get_path,
    matches,
    merge,
    size_of,
)

MB = 1024 * 1024
MAX_TABLES = 200


async def hold_cap_lock(session: Any, key: str) -> bool:
    """Until the transaction ends, others asking for ``key`` wait (Postgres).

    A cap is counted, then a row added; two requests at once would both count under the
    cap and both add. Holding this lock across the count and the insert lets one finish
    first. Returns whether a lock was taken (other databases run one writer anyway).
    """
    bind = session.get_bind()
    if bind is None or bind.dialect.name != "postgresql":
        return False
    await session.execute(select(func.pg_advisory_xact_lock(func.hashtextextended(key, 0))))
    return True
MAX_INSERT = 1000
MAX_BULK = 10_000
SHOWN_WRITES = 100
STATEMENT_TIMEOUT_MS = 10_000


def record_id(table: str, key: str) -> str:
    return f"{table}:{key}"


def new_key() -> str:
    return uuid.uuid4().hex[:20]


class Engine:
    """One storage, one actor. ``careful`` is for agents: no bulk change without a target."""

    def __init__(
        self,
        session: AsyncSession,
        storage: Storage,
        *,
        actor: str,
        can_write: bool = True,
        can_define: bool = True,
        careful: bool = False,
        max_rows: int = 1000,
    ) -> None:
        self.session = session
        self.storage = storage
        self.tid = storage.tenant_id
        self.actor = actor[:255]
        self.can_write = can_write
        self.can_define = can_define
        self.careful = careful
        self.max_rows = max_rows
        bind = session.bind
        self.postgres = bool(bind is not None and bind.dialect.name == "postgresql")
        self._tables: dict[str, StorageTable | None] = {}
        self._locked: set[uuid.UUID] = set()

    # ---- running ------------------------------------------------------------------------------

    async def run(self, query: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        statements = lang.parse(query, params)
        for statement in statements:
            self._allowed(statement)
        if self.postgres:
            await self.session.execute(
                text(f"SET LOCAL statement_timeout = {int(STATEMENT_TIMEOUT_MS)}")
            )
        results: list[dict[str, Any]] = []
        for number, statement in enumerate(statements, start=1):
            started = time.perf_counter()
            try:
                result, count, truncated = await self._one(statement)
            except QueryError as exc:
                raise QueryError(
                    f"Statement {number} ({lang.kind(statement)}): {exc}"
                    if len(statements) > 1
                    else str(exc)
                ) from exc
            results.append(
                {
                    "statement": number,
                    "kind": lang.kind(statement),
                    "result": result,
                    "count": count,
                    "truncated": truncated,
                    "time_ms": round((time.perf_counter() - started) * 1000, 2),
                }
            )
        return results

    def _allowed(self, statement: lang.Statement) -> None:
        if isinstance(statement, lang.DDL) and not self.can_define:
            raise QueryError(
                "Only workspace admins can define or remove tables, fields and indexes."
            )
        if isinstance(statement, lang.WRITES) and not self.can_write:
            raise QueryError(f"{self.storage.name} is read-only here.")
        if self.careful and isinstance(statement, lang.Update | lang.Delete):
            if statement.key is None and statement.where is None:
                raise QueryError(
                    "Say which records: add a WHERE condition or a record id (table:id)."
                )

    async def _one(self, statement: lang.Statement) -> tuple[Any, int, bool]:
        if isinstance(statement, lang.Select):
            return await self._select(statement)
        if isinstance(statement, lang.Create):
            out = await self.create(
                statement.table, statement.key, statement.content, statement.sets
            )
            return [out], 1, False
        if isinstance(statement, lang.Insert):
            if len(statement.records) > MAX_INSERT:
                raise QueryError(f"Insert at most {MAX_INSERT:,} records at a time.")
            outs = [await self.create(statement.table, None, item) for item in statement.records]
            return outs[:SHOWN_WRITES], len(outs), len(outs) > SHOWN_WRITES
        if isinstance(statement, lang.Update):
            outs = await self._update(statement)
            return outs[:SHOWN_WRITES], len(outs), len(outs) > SHOWN_WRITES
        if isinstance(statement, lang.Delete):
            count = await self._delete(statement)
            return [], count, False
        if isinstance(statement, lang.DefineTable):
            table = await self.define_table(
                statement.table, statement.mode, statement.if_not_exists
            )
            return [self.describe(table)], 1, False
        if isinstance(statement, lang.DefineField):
            table = await self.define_field(
                statement.table,
                dotted(statement.path),
                statement.type,
                statement.default if statement.has_default else MISSING,
            )
            return [self.describe(table)], 1, False
        if isinstance(statement, lang.DefineIndex):
            table = await self.define_index(
                statement.table,
                statement.name,
                [dotted(path) for path in statement.fields],
                statement.unique,
            )
            return [self.describe(table)], 1, False
        if isinstance(statement, lang.Remove):
            if statement.what == "table":
                await self.remove_table(statement.table)
            elif statement.what == "field":
                await self.remove_field(statement.table, statement.name)
            else:
                await self.remove_index(statement.table, statement.name)
            return [], 1, False
        if isinstance(statement, lang.Info):
            return [await self.info(statement.table)], 1, False
        raise QueryError("That statement isn't supported.")

    # ---- tables -------------------------------------------------------------------------------

    async def table(self, name: str) -> StorageTable | None:
        if name not in self._tables:
            self._tables[name] = await self.session.scalar(
                select(StorageTable).where(
                    StorageTable.tenant_id == self.tid,
                    StorageTable.storage_id == self.storage.id,
                    StorageTable.name == name,
                )
            )
        return self._tables[name]

    async def tables(self) -> list[StorageTable]:
        return list(
            (
                await self.session.scalars(
                    select(StorageTable)
                    .where(
                        StorageTable.tenant_id == self.tid,
                        StorageTable.storage_id == self.storage.id,
                    )
                    .order_by(StorageTable.name)
                )
            ).all()
        )

    async def _writable_table(self, name: str) -> StorageTable:
        """The table to write to, created on first write in a schemaless storage."""
        found = await self.table(check_table_name(name))
        if found is not None:
            return found
        if self.storage.schema_mode == "schemafull":
            raise QueryError(
                f"There is no table {name}. This storage is schemafull: define the table first."
            )
        return await self._new_table(name, None)

    async def _new_table(self, name: str, mode: str | None) -> StorageTable:
        check_table_name(name)
        await hold_cap_lock(self.session, f"storage-tables:{self.storage.id}")
        count = await self.session.scalar(
            select(func.count())
            .select_from(StorageTable)
            .where(StorageTable.tenant_id == self.tid, StorageTable.storage_id == self.storage.id)
        )
        if int(count or 0) >= MAX_TABLES:
            raise QueryError(f"A storage holds at most {MAX_TABLES} tables.")
        row = StorageTable(
            tenant_id=self.tid,
            storage_id=self.storage.id,
            name=name,
            schema_mode=mode or self.storage.schema_mode,
            fields=[],
            indexes=[],
            record_count=0,
            used_bytes=0,
            created_by=self.actor,
        )
        try:
            async with self.session.begin_nested():
                self.session.add(row)
                await self.session.flush()
            await self.session.refresh(row)
        except IntegrityError:
            # Someone else created it a moment ago.
            self._tables.pop(name, None)
            found = await self.table(name)
            if found is None:
                raise
            return found
        self._tables[name] = row
        return row

    async def _saved(self, row: Any) -> None:
        """Flush, then reload server-set columns (updated_at) so callers can read them."""
        await self.session.flush()
        await self.session.refresh(row)

    async def _existing(self, name: str) -> StorageTable:
        found = await self.table(check_table_name(name))
        if found is None:
            raise QueryError(f"There is no table {name}.")
        return found

    async def define_table(
        self, name: str, mode: str | None, if_not_exists: bool = False
    ) -> StorageTable:
        if mode is not None and mode not in {"schemaless", "schemafull"}:
            raise QueryError("A table is schemaless or schemafull.")
        found = await self.table(check_table_name(name))
        if found is None:
            return await self._new_table(name, mode)
        if mode and not if_not_exists and found.schema_mode != mode:
            found.schema_mode = mode
            await self._saved(found)
        return found

    async def define_field(
        self, table_name: str, path: str, type_name: str, default: Any = MISSING
    ) -> StorageTable:
        table = await self.table(check_table_name(table_name)) or await self._new_table(
            table_name, None
        )
        parts = check_path(path)
        type_name = check_type_name(type_name)
        if default is not MISSING and not matches(default, type_name):
            raise QueryError(f"The default for {path} doesn't match its type {type_name}.")
        fields = [item for item in table.fields if item.get("name") != dotted(parts)]
        if len(fields) >= MAX_FIELDS:
            raise QueryError(f"A table has at most {MAX_FIELDS} fields.")
        spec: dict[str, Any] = {"name": dotted(parts), "type": type_name}
        if default is not MISSING:
            spec["default"] = default
        table.fields = sorted([*fields, spec], key=lambda item: str(item["name"]))
        await self._saved(table)
        return table

    async def remove_field(self, table_name: str, path: str) -> StorageTable:
        table = await self._existing(table_name)
        if not any(item.get("name") == path for item in table.fields):
            raise QueryError(f"{table_name} has no field {path}.")
        users = [item["name"] for item in table.indexes if path in item.get("fields", [])]
        if users:
            raise QueryError(f"The index {users[0]} uses {path}; remove the index first.")
        table.fields = [item for item in table.fields if item.get("name") != path]
        await self._saved(table)
        return table

    async def define_index(
        self, table_name: str, name: str, fields: Sequence[str], unique: bool
    ) -> StorageTable:
        table = await self._existing(table_name)
        if not lang.NAME.fullmatch(name or ""):
            raise QueryError("Index names are letters, numbers or _.")
        if any(item.get("name") == name for item in table.indexes):
            raise QueryError(f"{table_name} already has an index {name}.")
        if len(table.indexes) >= MAX_INDEXES:
            raise QueryError(f"A table has at most {MAX_INDEXES} indexes.")
        paths = [check_path(item) for item in fields]
        if not paths or len(paths) > MAX_INDEX_FIELDS or len(set(paths)) != len(paths):
            raise QueryError(f"An index covers 1–{MAX_INDEX_FIELDS} different fields.")
        if unique:
            await self._refuse_duplicates(table, paths, name)
        table.indexes = [
            *table.indexes,
            {"name": name, "fields": [dotted(path) for path in paths], "unique": unique},
        ]
        await self._saved(table)
        return table

    async def remove_index(self, table_name: str, name: str) -> StorageTable:
        table = await self._existing(table_name)
        if not any(item.get("name") == name for item in table.indexes):
            raise QueryError(f"{table_name} has no index {name}.")
        table.indexes = [item for item in table.indexes if item.get("name") != name]
        await self._saved(table)
        return table

    async def remove_table(self, name: str) -> None:
        table = await self._existing(name)
        freed = await self.session.scalar(
            select(func.coalesce(func.sum(StorageRecord.size_bytes), 0)).where(
                StorageRecord.tenant_id == self.tid, StorageRecord.table_id == table.id
            )
        )
        await self.session.execute(
            delete(StorageRecord)
            .where(StorageRecord.tenant_id == self.tid, StorageRecord.table_id == table.id)
            .execution_options(synchronize_session=False)
        )
        await self.session.delete(table)
        await self.session.flush()
        self._tables.pop(name, None)
        await self._charge_storage(-int(freed or 0))

    def describe(self, table: StorageTable) -> dict[str, Any]:
        return {
            "table": table.name,
            "mode": table.schema_mode,
            "fields": table.fields,
            "indexes": table.indexes,
            "records": table.record_count,
            "bytes": table.used_bytes,
        }

    async def info(self, table_name: str | None) -> dict[str, Any]:
        if table_name is None:
            return {
                "storage": self.storage.name,
                "mode": self.storage.schema_mode,
                "used_bytes": self.storage.used_bytes,
                "quota_mb": self.storage.quota_mb,
                "tables": {
                    table.name: {
                        "mode": table.schema_mode,
                        "records": table.record_count,
                        "fields": len(table.fields),
                    }
                    for table in await self.tables()
                },
            }
        return self.describe(await self._existing(table_name))

    # ---- quota --------------------------------------------------------------------------------

    async def _charge_storage(self, delta: int) -> None:
        if delta == 0:
            return
        limit = Storage.quota_mb * MB
        new_total = await self.session.scalar(
            update(Storage)
            .where(
                Storage.tenant_id == self.tid,
                Storage.id == self.storage.id,
                or_(literal(delta) <= 0, Storage.used_bytes + delta <= limit),
            )
            .values(used_bytes=self._at_least_zero(Storage.used_bytes + delta))
            .returning(Storage.used_bytes)
            .execution_options(synchronize_session=False)
        )
        if new_total is None:
            raise QueryError(
                f"{self.storage.name} is full ({self.storage.quota_mb} MB). Free some space or "
                "ask an admin for a bigger quota."
            )
        set_committed_value(self.storage, "used_bytes", int(new_total))

    def _at_least_zero(self, value: Any) -> Any:
        return func.greatest(value, 0) if self.postgres else func.max(value, 0)

    async def _charge(self, table: StorageTable, delta: int, count: int) -> None:
        await self._charge_storage(delta)
        row = (
            await self.session.execute(
                update(StorageTable)
                .where(StorageTable.tenant_id == self.tid, StorageTable.id == table.id)
                .values(
                    used_bytes=StorageTable.used_bytes + delta,
                    record_count=StorageTable.record_count + count,
                )
                .returning(StorageTable.used_bytes, StorageTable.record_count)
                .execution_options(synchronize_session=False)
            )
        ).first()
        if row is not None:
            set_committed_value(table, "used_bytes", int(row[0]))
            set_committed_value(table, "record_count", int(row[1]))

    # ---- records ------------------------------------------------------------------------------

    def _base(self, table: StorageTable) -> ColumnElement[bool]:
        return and_(StorageRecord.tenant_id == self.tid, StorageRecord.table_id == table.id)

    def out(self, table: StorageTable, row: StorageRecord) -> dict[str, Any]:
        return {"id": record_id(table.name, row.key), **(row.data or {})}

    async def record(self, table: StorageTable, key: str) -> StorageRecord | None:
        query = select(StorageRecord).where(self._base(table), StorageRecord.key == key)
        if self.postgres:
            query = query.with_for_update()
        return await self.session.scalar(query)

    def _key_from(self, table: StorageTable, key: str | None, data: dict[str, Any]) -> str:
        given = data.pop("id", None)
        if given is not None:
            given = str(given)
            if given.startswith(f"{table.name}:"):
                given = given[len(table.name) + 1 :]
            if key is not None and given != key:
                raise QueryError("A record's id can't be changed.")
        return check_key(key or given or new_key())

    def _shaped(self, table: StorageTable, data: dict[str, Any]) -> tuple[dict[str, Any], int]:
        shaped = apply_schema(data, mode=table.schema_mode, fields=table.fields, table=table.name)
        size = size_of(shaped)
        if size > MAX_RECORD_BYTES:
            raise QueryError("A record is at most 1 MB.")
        return shaped, size

    async def create(
        self,
        table_name: str,
        key: str | None,
        content: dict[str, Any] | None = None,
        sets: list[lang.Assign] | None = None,
    ) -> dict[str, Any]:
        if not self.can_write:
            raise QueryError(f"{self.storage.name} is read-only here.")
        if not isinstance(content or {}, dict):
            raise QueryError("A record must be an object.")
        table = await self._writable_table(table_name)
        data = dict(content or {})
        key = self._key_from(table, key, data)
        if sets:
            data = apply_sets(data, sets)
        shaped, size = self._shaped(table, data)
        await self._lock(table)
        if await self.record(table, key) is not None:
            raise QueryError(f"{record_id(table.name, key)} already exists.")
        await self._check_unique(table, shaped, key)
        await self._charge(table, size, 1)
        row = StorageRecord(
            tenant_id=self.tid,
            storage_id=self.storage.id,
            table_id=table.id,
            key=key,
            data=shaped,
            size_bytes=size,
            created_by=self.actor,
            updated_by=self.actor,
        )
        try:
            async with self.session.begin_nested():
                self.session.add(row)
                await self.session.flush()
        except IntegrityError as exc:
            raise QueryError(f"{record_id(table.name, key)} already exists.") from exc
        await self.session.refresh(row)
        return self.out(table, row)

    async def save(
        self, table: StorageTable, row: StorageRecord, data: dict[str, Any]
    ) -> dict[str, Any]:
        """Replace a record's data (already merged by the caller)."""
        if not self.can_write:
            raise QueryError(f"{self.storage.name} is read-only here.")
        data = dict(data)
        self._key_from(table, row.key, data)
        shaped, size = self._shaped(table, data)
        await self._lock(table)
        await self._check_unique(table, shaped, row.key)
        await self._charge(table, size - row.size_bytes, 0)
        row.data = shaped
        row.size_bytes = size
        row.updated_by = self.actor
        await self._saved(row)
        return self.out(table, row)

    async def delete_record(self, table_name: str, key: str) -> bool:
        if not self.can_write:
            raise QueryError(f"{self.storage.name} is read-only here.")
        table = await self.table(check_table_name(table_name))
        if table is None:
            return False
        return await self._delete(lang.Delete(table_name, check_key(key))) > 0

    async def _update(self, statement: lang.Update) -> list[dict[str, Any]]:
        if statement.upsert:
            table = await self._writable_table(statement.table)
        else:
            found = await self.table(check_table_name(statement.table))
            if found is None:
                return []
            table = found
        if statement.key is not None:
            row = await self.record(table, statement.key)
            rows = [] if row is None else [row]
            if row is not None and statement.where is not None:
                rows = [
                    item for item in await self._rows(table, statement.where, keys=[statement.key])
                ]
            if row is None and statement.upsert:
                data = {} if statement.mode == "set" else dict(statement.content or {})
                return [await self.create(table.name, statement.key, data, statement.sets)]
        else:
            rows = await self._rows(table, statement.where)
        outs = []
        for row in rows:
            current = dict(row.data or {})
            if statement.mode == "set":
                data = apply_sets(current, statement.sets)
            elif statement.mode == "merge":
                patch = dict(statement.content or {})
                self._key_from(table, row.key, patch)
                data = merge(current, patch)
            else:
                data = dict(statement.content or {})
            outs.append(await self.save(table, row, data))
        return outs

    async def _rows(
        self, table: StorageTable, where: lang.Cond | None, keys: list[str] | None = None
    ) -> list[StorageRecord]:
        query = select(StorageRecord).where(self._base(table))
        if where is not None:
            query = query.where(self.condition(where))
        if keys is not None:
            query = query.where(StorageRecord.key.in_(keys))
        query = query.order_by(StorageRecord.created_at, StorageRecord.key).limit(MAX_BULK + 1)
        if self.postgres:
            query = query.with_for_update()
        rows = list((await self.session.scalars(query)).all())
        if len(rows) > MAX_BULK:
            raise QueryError(
                f"That would change more than {MAX_BULK:,} records; narrow it with WHERE."
            )
        return rows

    async def _delete(self, statement: lang.Delete) -> int:
        table = await self.table(check_table_name(statement.table))
        if table is None:
            return 0
        query = delete(StorageRecord).where(self._base(table))
        if statement.key is not None:
            query = query.where(StorageRecord.key == statement.key)
        if statement.where is not None:
            query = query.where(self.condition(statement.where))
        rows = (
            await self.session.execute(
                query.returning(StorageRecord.size_bytes).execution_options(
                    synchronize_session=False
                )
            )
        ).all()
        if rows:
            await self._charge(table, -sum(int(row[0]) for row in rows), -len(rows))
        return len(rows)

    async def _lock(self, table: StorageTable) -> None:
        """Serialise writers of a table that has unique indexes (Postgres)."""
        if not self.postgres or table.id in self._locked:
            return
        if not any(item.get("unique") for item in table.indexes):
            return
        await self.session.execute(
            select(func.pg_advisory_xact_lock(func.hashtextextended(str(table.id), 0)))
        )
        self._locked.add(table.id)

    async def _check_unique(self, table: StorageTable, data: dict[str, Any], key: str) -> None:
        for index in table.indexes:
            if not index.get("unique"):
                continue
            paths = [tuple(str(item).split(".")) for item in index.get("fields", [])]
            values = [get_path(data, path) for path in paths]
            if any(value is MISSING or value is None for value in values):
                continue
            condition = lang.And(
                tuple(
                    lang.Cmp(path, "eq", value) for path, value in zip(paths, values, strict=True)
                )
            )
            clash = await self.session.scalar(
                select(StorageRecord.key)
                .where(self._base(table), self.condition(condition), StorageRecord.key != key)
                .limit(1)
            )
            if clash is not None:
                shown = ", ".join(json.dumps(value)[:60] for value in values)
                raise QueryError(
                    f"{record_id(table.name, clash)} already has {shown} "
                    f"(unique index {index.get('name')})."
                )

    async def _refuse_duplicates(
        self, table: StorageTable, paths: list[tuple[str, ...]], name: str
    ) -> None:
        values = [self._at(path) for path in paths]
        clash = (
            await self.session.execute(
                select(func.count())
                .where(self._base(table), *[value.is_not(None) for value in values])
                .group_by(*values)
                .having(func.count() > 1)
                .limit(1)
            )
        ).first()
        if clash is not None:
            raise QueryError(
                f"Some records share the same {', '.join(dotted(p) for p in paths)}, so {name} "
                "can't be unique yet."
            )

    async def page(
        self, table: StorageTable, *, limit: int, offset: int
    ) -> tuple[list[StorageRecord], int]:
        total = await self.session.scalar(
            select(func.count()).select_from(StorageRecord).where(self._base(table))
        )
        rows = (
            await self.session.scalars(
                select(StorageRecord)
                .where(self._base(table))
                .order_by(StorageRecord.created_at.desc(), StorageRecord.key)
                .limit(limit)
                .offset(offset)
            )
        ).all()
        return list(rows), int(total or 0)

    # ---- select -------------------------------------------------------------------------------

    async def _select(self, statement: lang.Select) -> tuple[Any, int, bool]:
        table = await self.table(check_table_name(statement.table))
        if statement.count is not None:
            if table is None:
                return [{statement.count: 0}], 1, False
            counting = select(func.count()).select_from(StorageRecord).where(self._base(table))
            if statement.key is not None:
                counting = counting.where(StorageRecord.key == statement.key)
            if statement.where is not None:
                counting = counting.where(self.condition(statement.where))
            return [{statement.count: int(await self.session.scalar(counting) or 0)}], 1, False
        if table is None:
            return [], 0, False
        limit = min(
            statement.limit if statement.limit is not None else self.max_rows, self.max_rows
        )
        query = select(StorageRecord).where(self._base(table))
        if statement.key is not None:
            query = query.where(StorageRecord.key == statement.key)
        if statement.where is not None:
            query = query.where(self.condition(statement.where))
        for path, desc in statement.order:
            column: Any = StorageRecord.key if path == ("id",) else self._at(path)
            query = query.order_by(
                column.desc().nulls_last() if desc else column.asc().nulls_last()
            )
        query = query.order_by(StorageRecord.created_at, StorageRecord.key)
        query = query.offset(statement.start).limit(limit + 1)
        rows = list((await self.session.scalars(query)).all())
        truncated = len(rows) > limit and (statement.limit is None or statement.limit > limit)
        rows = rows[:limit]
        if statement.value is not None:
            values = [self._pick(table, row, statement.value) for row in rows]
            result: list[Any] = [value for value in values if value is not MISSING]
        elif statement.fields is None:
            result = [self.out(table, row) for row in rows]
        else:
            result = []
            for row in rows:
                item: dict[str, Any] = {}
                for path, alias in statement.fields:
                    value = self._pick(table, row, path)
                    if value is not MISSING:
                        item[alias] = value
                result.append(item)
        return result, len(result), truncated

    def _pick(self, table: StorageTable, row: StorageRecord, path: lang.Path) -> Any:
        if path == ("id",):
            return record_id(table.name, row.key)
        return get_path(row.data or {}, path)

    # ---- conditions ---------------------------------------------------------------------------

    def condition(self, cond: lang.Cond) -> ColumnElement[bool]:
        if isinstance(cond, lang.And):
            return and_(*[self.condition(item) for item in cond.items])
        if isinstance(cond, lang.Or):
            return or_(*[self.condition(item) for item in cond.items])
        if isinstance(cond, lang.Not):
            return not_(self.condition(cond.item))
        if cond.path == ("id",):
            return func.coalesce(self._key_cmp(cond), false())
        return func.coalesce(self._cmp(cond), false())

    def _key_cmp(self, cond: lang.Cmp) -> ColumnElement[bool]:
        def key_of(value: Any) -> str:
            raw = str(value)
            return raw.split(":", 1)[1] if ":" in raw else raw

        column = StorageRecord.key
        op, value = cond.op, cond.value
        if op == "eq":
            return column == key_of(value)
        if op == "ne":
            return column != key_of(value)
        if op in {"in", "nin"}:
            keys = [key_of(item) for item in value][:1000]
            return column.in_(keys) if op == "in" else column.not_in(keys)
        if op in {"lt", "le", "gt", "ge"}:
            return {
                "lt": column < key_of(value),
                "le": column <= key_of(value),
                "gt": column > key_of(value),
                "ge": column >= key_of(value),
            }[op]
        if op in {"fuzzy", "contains"}:
            return (
                func.instr(func.lower(column), str(value).lower()) > 0
                if not self.postgres
                else (func.strpos(func.lower(column), str(value).lower()) > 0)
            )
        if op == "some":
            return true()
        if op == "none":
            return false()
        raise QueryError(f"id can't be compared with {op}.")

    # The field at a path: jsonb on Postgres, the SQL value on SQLite.
    def _at(self, path: lang.Path) -> Any:
        if self.postgres:
            data = type_coerce(StorageRecord.data, JSONB)
            return data.op("#>", return_type=JSONB)(literal(list(path), ARRAY(Text)))
        return func.json_extract(StorageRecord.data, self._json_path(path))

    def _text_at(self, path: lang.Path) -> Any:
        if self.postgres:
            data = type_coerce(StorageRecord.data, JSONB)
            return data.op("#>>", return_type=Text)(literal(list(path), ARRAY(Text)))
        return func.json_extract(StorageRecord.data, self._json_path(path))

    def _type_at(self, path: lang.Path) -> Any:
        if self.postgres:
            return func.jsonb_typeof(self._at(path))
        return func.json_type(StorageRecord.data, self._json_path(path))

    @staticmethod
    def _json_path(path: lang.Path) -> str:
        # Parts are validated names ([A-Za-z_][A-Za-z0-9_]*), so quoting is safe.
        return "$" + "".join(f'."{part}"' for part in path)

    @staticmethod
    def _jsonb(value: Any) -> Any:
        return cast(literal(json.dumps(value)), JSONB)

    def _types(self, value: Any) -> list[str]:
        if isinstance(value, bool):
            return ["boolean"] if self.postgres else ["true" if value else "false"]
        if isinstance(value, int | float):
            return ["number"] if self.postgres else ["integer", "real"]
        if isinstance(value, str):
            return ["string"] if self.postgres else ["text"]
        if isinstance(value, list):
            return ["array"]
        return ["object"]

    def _eq(self, path: lang.Path, value: Any) -> ColumnElement[bool]:
        if self.postgres:
            if isinstance(value, dict | list):
                return self._at(path) == self._jsonb(value)
            nested: Any = value
            for part in reversed(path):
                nested = {part: nested}
            data = type_coerce(StorageRecord.data, JSONB)
            # data @> {"a": {"b": value}}: served by the GIN index.
            return data.op("@>", return_type=Boolean)(self._jsonb(nested))
        kind = self._type_at(path)
        if isinstance(value, bool):
            return kind == ("true" if value else "false")
        if isinstance(value, dict | list):
            return and_(
                kind == self._types(value)[0],
                self._at(path) == json.dumps(value, separators=(",", ":"), ensure_ascii=False),
            )
        return and_(kind.in_(self._types(value)), self._at(path) == value)

    def _contains(self, path: lang.Path, value: Any) -> ColumnElement[bool]:
        if self.postgres:
            in_array = self._at(path).op("@>", return_type=Boolean)(self._jsonb([value]))
            if isinstance(value, str):
                return or_(
                    in_array,
                    and_(
                        self._type_at(path) == "string",
                        func.strpos(self._text_at(path), value) > 0,
                    ),
                )
            return in_array
        items = func.json_each(StorageRecord.data, self._json_path(path)).table_valued(
            "value", "type"
        )
        match = items.c.value == (
            json.dumps(value, separators=(",", ":"), ensure_ascii=False)
            if isinstance(value, dict | list)
            else value
        )
        if isinstance(value, bool):
            match = items.c.type == ("true" if value else "false")
        member = and_(
            self._type_at(path) == "array",
            exists(select(literal(1)).select_from(items).where(match)),
        )
        if isinstance(value, str):
            return or_(
                member,
                and_(self._type_at(path) == "text", func.instr(self._at(path), value) > 0),
            )
        return member

    def _cmp(self, cond: lang.Cmp) -> ColumnElement[bool]:
        path, op, value = cond.path, cond.op, cond.value
        if op == "none":
            return or_(self._type_at(path).is_(None), self._type_at(path) == "null")
        if op == "some":
            return and_(self._type_at(path).is_not(None), self._type_at(path) != "null")
        if op == "eq":
            return self._eq(path, value)
        if op == "ne":
            return not_(func.coalesce(self._eq(path, value), false()))
        if op in {"lt", "le", "gt", "ge"}:
            target = self._jsonb(value) if self.postgres else value
            field = self._at(path)
            compared = {
                "lt": field < target,
                "le": field <= target,
                "gt": field > target,
                "ge": field >= target,
            }[op]
            return and_(self._type_at(path).in_(self._types(value)), compared)
        if op in {"fuzzy", "nfuzzy"}:
            text_value = self._text_at(path)
            found = (
                func.strpos(func.lower(text_value), value.lower()) > 0
                if self.postgres
                else func.instr(func.lower(text_value), value.lower()) > 0
            )
            string_type = "string" if self.postgres else "text"
            hit = and_(self._type_at(path) == string_type, found)
            return hit if op == "fuzzy" else not_(func.coalesce(hit, false()))
        if op in {"contains", "ncontains"}:
            hit = self._contains(path, value)
            return hit if op == "contains" else not_(func.coalesce(hit, false()))
        if op == "all":
            items = value[:100]
            if not items:
                return true()
            return and_(*[func.coalesce(self._contains(path, item), false()) for item in items])
        if op == "any":
            items = value[:100]
            if not items:
                return false()
            return or_(*[func.coalesce(self._contains(path, item), false()) for item in items])
        if op in {"in", "nin"}:
            items = value[:1000]
            hit = (
                or_(
                    *[
                        func.coalesce(self._eq(path, item), false())
                        for item in items
                        if item is not None
                    ]
                )
                if items
                else false()
            )
            if None in items:
                hit = or_(hit, self._cmp(lang.Cmp(path, "none")))
            return hit if op == "in" else not_(hit)
        raise QueryError(f"Unknown comparison {op}.")
