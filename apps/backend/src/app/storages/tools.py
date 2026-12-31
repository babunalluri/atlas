"""Storage access for agents, teams and their Python tools.

An agent or team with **Enable storage** on can use every active storage in
its workspace, or only the ones its settings pick, by name. Reading is always
allowed; writing only when its settings say so. The same access is handed to
its editable Python tools as ``self.storage`` (through the sandbox callback,
``/internal/sandbox/storage/{run_id}``).

Agents and tools never define or remove tables (admins do), and never change or
delete records in bulk without saying which (a WHERE condition or a record id).
Each call runs in its own short transaction in the workspace (RLS), so a run
never holds locks between calls. Problems come back as words, never as crashes.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import select

from app.core.logging import get_logger
from app.db import session as db_session
from app.db.models import Storage
from app.storages.engine import Engine
from app.storages.language import QueryError
from app.storages.schema import check_key, check_table_name, merge
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

MAX_ANSWER = 20_000
MAX_ROWS = 100


class StorageUnavailable(Exception):
    """A refusal to pass on in words (unknown storage, read-only, bad query…)."""


def _answer(value: Any) -> str:
    text = json.dumps(value, ensure_ascii=False, default=str)
    if len(text) <= MAX_ANSWER:
        return text
    return text[:MAX_ANSWER] + "…(truncated: ask for fewer records or fields)"


def _key(record_id: str) -> str:
    raw = (record_id or "").strip()
    return check_key(raw.split(":", 1)[1] if ":" in raw else raw)


@dataclass
class StorageAccess:
    """Which storages one run may use, and how. Plain data, so a sandbox run can carry it."""

    tenant_id: uuid.UUID
    scope: str  # all | selected
    storage_ids: list[uuid.UUID] = field(default_factory=list)
    write: bool = False
    actor: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "tenant_id": str(self.tenant_id),
            "scope": self.scope,
            "storage_ids": [str(item) for item in self.storage_ids],
            "write": self.write,
            "actor": self.actor,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> StorageAccess:
        return cls(
            tenant_id=uuid.UUID(str(raw["tenant_id"])),
            scope="selected" if raw.get("scope") == "selected" else "all",
            storage_ids=[uuid.UUID(str(item)) for item in raw.get("storage_ids") or []],
            write=bool(raw.get("write")),
            actor=str(raw.get("actor") or "")[:255],
        )

    # -- the storages --

    def _filter(self, query: Any) -> Any:
        query = query.where(Storage.tenant_id == self.tenant_id, Storage.active.is_(True))
        if self.scope == "selected":
            query = query.where(Storage.id.in_(self.storage_ids or [uuid.uuid4()]))
        return query

    async def names(self, session: Any) -> list[str]:
        return list(
            (await session.scalars(self._filter(select(Storage.name)).order_by(Storage.name))).all()
        )

    async def _with_engine(
        self, storage_name: str, work: Callable[[Engine], Awaitable[Any]]
    ) -> Any:
        try:
            async with db_session.SessionFactory() as session, session.begin():
                await db_session.apply_tenant_guc(session, self.tenant_id)
                storage = await session.scalar(
                    self._filter(select(Storage)).where(
                        Storage.name == (storage_name or "").strip()
                    )
                )
                if storage is None:
                    names = ", ".join(await self.names(session)) or "none"
                    raise StorageUnavailable(
                        f"No storage named {storage_name!r} is available here. "
                        f"Storages you can use: {names}."
                    )
                engine = Engine(
                    session,
                    storage,
                    actor=self.actor,
                    can_write=self.write,
                    can_define=False,
                    careful=True,
                    max_rows=MAX_ROWS,
                )
                return await work(engine)
        except QueryError as exc:
            raise StorageUnavailable(f"Storage problem: {exc}") from exc

    # -- what agents and tools can do --

    async def overview(self) -> list[dict[str, Any]]:
        async with db_session.SessionFactory() as session, session.begin():
            await db_session.apply_tenant_guc(session, self.tenant_id)
            storages = (
                await session.scalars(self._filter(select(Storage)).order_by(Storage.name))
            ).all()
            out = []
            for storage in storages:
                engine = Engine(session, storage, actor=self.actor)
                out.append(
                    {
                        "storage": storage.name,
                        "description": storage.description,
                        "access": "read and write" if self.write else "read only",
                        "tables": [
                            {
                                "table": table.name,
                                "records": table.record_count,
                                "mode": table.schema_mode,
                                "fields": {
                                    str(item["name"]): str(item.get("type", "any"))
                                    for item in table.fields
                                },
                            }
                            for table in await engine.tables()
                        ],
                    }
                )
            return out

    async def query(self, storage: str, query: str, params: dict[str, Any] | None = None) -> Any:
        async def work(engine: Engine) -> Any:
            results = await engine.run(query, params or {})
            if len(results) == 1:
                one = results[0]
                if one["truncated"]:
                    return {"result": one["result"], "truncated": True}
                return one["result"]
            return [
                {"statement": item["statement"], "kind": item["kind"], "result": item["result"]}
                for item in results
            ]

        return await self._with_engine(storage, work)

    async def get(self, storage: str, table: str, record_id: str) -> Any:
        async def work(engine: Engine) -> Any:
            found = await engine.table(check_table_name(table))
            row = await engine.record(found, _key(record_id)) if found else None
            return engine.out(found, row) if found and row else None

        return await self._with_engine(storage, work)

    async def save(
        self, storage: str, table: str, record: dict[str, Any], record_id: str = ""
    ) -> Any:
        async def work(engine: Engine) -> Any:
            if not isinstance(record, dict):
                raise QueryError("The record must be an object of fields.")
            check_table_name(table)
            key = _key(record_id) if (record_id or "").strip() else None
            if key:
                found = await engine.table(table)
                row = await engine.record(found, key) if found else None
                if found is not None and row is not None:
                    return await engine.save(found, row, merge(dict(row.data or {}), record))
            return await engine.create(table, key, dict(record))

        return await self._with_engine(storage, work)

    async def delete(self, storage: str, table: str, record_id: str) -> Any:
        async def work(engine: Engine) -> Any:
            return {"deleted": await engine.delete_record(table, _key(record_id))}

        return await self._with_engine(storage, work)

    async def handle(self, op: str, args: dict[str, Any]) -> Any:
        """One call from a Python tool (``self.storage``); raises StorageUnavailable."""
        if op == "list":
            return await self.overview()
        storage = str(args.get("storage") or "")
        if op == "query":
            params = args.get("params") or {}
            if not isinstance(params, dict):
                raise StorageUnavailable("params must be an object.")
            return await self.query(storage, str(args.get("query") or ""), params)
        table = str(args.get("table") or "")
        record_id = str(args.get("id") or "")
        if op == "get":
            return await self.get(storage, table, record_id)
        if op == "save":
            record = args.get("record")
            if not isinstance(record, dict):
                raise StorageUnavailable("record must be an object of fields.")
            return await self.save(storage, table, record, record_id)
        if op == "delete":
            return await self.delete(storage, table, record_id)
        raise StorageUnavailable(f"Unknown storage operation {op!r}.")


async def _said(work: Awaitable[Any]) -> str:
    try:
        return _answer(await work)
    except StorageUnavailable as exc:
        return str(exc)
    except Exception:  # noqa: BLE001 - the agent gets words, the log gets the details
        logger.exception("Storage tool failed")
        return "The storage couldn't be reached just now. Try again shortly."


def build(access: StorageAccess) -> list[Any]:
    async def list_storages() -> str:
        """List the storages you can use, with their tables, fields and record counts."""
        return await _said(access.overview())

    async def query_storage(storage: str, query: str, params: dict[str, Any] | None = None) -> str:
        """Run a query on a storage (a small SurrealQL-like language).

        Examples:
          SELECT * FROM orders WHERE status = 'open' ORDER BY created DESC LIMIT 10
          SELECT count() FROM orders WHERE total > 100
          SELECT name, email FROM customers WHERE email ~ 'gmail'
          CREATE orders SET customer = 'Asha', total = 42, status = 'open', created = time::now()
          UPDATE orders:ord_1 SET status = 'shipped'
          UPDATE orders SET status = 'late' WHERE status = 'open' AND due < $today
          DELETE orders WHERE status = 'cancelled'
        Conditions: = != < <= > >= ~ (contains text, any case) CONTAINS IN, with AND / OR / NOT.
        Each record has an id like orders:ord_1. Use $name in the query for values in params.

        Args:
            storage: The storage's name (see list_storages).
            query: One or more statements separated by ;.
            params: Values for $name placeholders, e.g. {"today": "2026-12-24"}.
        """
        return await _said(access.query(storage, query, params))

    async def save_record(storage: str, table: str, record: dict[str, Any], id: str = "") -> str:  # noqa: A002
        """Save a record in a storage table: create it, or update the fields you give.

        The table is created on first use in a schemaless storage. Leave id empty
        for a new record with a new id; give an id to create or update that record.

        Args:
            storage: The storage's name.
            table: The table, e.g. orders.
            record: The fields to save, e.g. {"customer": "Asha", "total": 42}.
            id: The record id (without the table, e.g. ord_1), or empty for a new one.
        """
        return await _said(access.save(storage, table, record, id))

    async def delete_record(storage: str, table: str, id: str) -> str:  # noqa: A002
        """Delete one record from a storage table.

        Args:
            storage: The storage's name.
            table: The table, e.g. orders.
            id: The record id, e.g. ord_1 or orders:ord_1.
        """
        return await _said(access.delete(storage, table, id))

    tools: list[Any] = [list_storages, query_storage]
    if access.write:
        tools += [save_record, delete_record]
    return tools


def access_for(
    context: TenantContext,
    *,
    enabled: bool,
    scope: str,
    storage_ids: Sequence[uuid.UUID],
    write: bool,
    actor: str,
) -> StorageAccess | None:
    """The storage access a run gets from its agent's or team's settings, or None."""
    if not enabled:
        return None
    return StorageAccess(
        tenant_id=context.tenant_id,
        scope="selected" if scope == "selected" else "all",
        storage_ids=list(storage_ids),
        write=write,
        actor=actor[:255],
    )


async def storage_tools(session: Any, access: StorageAccess | None) -> tuple[list[Any], str | None]:
    """The tools for a run, and a line for its context naming the storages."""
    if access is None:
        return [], None
    names = await access.names(session)
    if not names:
        return [], None
    mode = "read and write" if access.write else "read"
    note = (
        f"You can {mode} records in these storages: {', '.join(names)}. "
        "Use list_storages to see their tables and query_storage to look things up."
    )
    return build(access), note


# ---- editable Python tools: self.storage ------------------------------------------------------

# Kept in the tool version's settings (so it is versioned with the tool) and
# stripped before the settings reach the sandbox.
TOOL_ACCESS_KEY = "storage_access"


class ToolStorageSettings(BaseModel):
    """What a Python tool's ``self.storage`` may do, wherever the tool runs."""

    access: Literal["none", "read", "write"] = "read"
    scope: Literal["all", "selected"] = "all"
    storage_ids: list[uuid.UUID] = Field(default_factory=list, max_length=10)


def tool_storage_settings(settings: dict[str, Any] | None) -> ToolStorageSettings:
    raw = (settings or {}).get(TOOL_ACCESS_KEY)
    if raw is None:
        return ToolStorageSettings()
    try:
        return ToolStorageSettings.model_validate(raw)
    except ValidationError:
        logger.warning("Ignoring invalid tool storage settings")
        return ToolStorageSettings(access="none")


def tool_access(
    settings: dict[str, Any] | None, *, tenant_id: Any, actor: str
) -> StorageAccess | None:
    if tenant_id is None:
        return None
    parsed = tool_storage_settings(settings)
    if parsed.access == "none":
        return None
    return StorageAccess(
        tenant_id=uuid.UUID(str(tenant_id)),
        scope=parsed.scope,
        storage_ids=list(parsed.storage_ids),
        write=parsed.access == "write",
        actor=actor[:255],
    )
