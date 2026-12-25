"""Minimal guest SDK — all HTTP goes through host HttpProxy IPC."""

from __future__ import annotations

from typing import Any

from atlas_sdk.ipc import http_proxy, rpc, storage_call

__all__ = [
    "Context",
    "HttpClient",
    "StorageClient",
    "StorageError",
    "emit_result",
    "http_proxy",
    "rpc",
]


class HttpClient:
    async def get(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        return await self.request("GET", url, params=params, headers=headers)

    async def post(
        self,
        url: str,
        *,
        json: dict[str, Any] | list[Any] | None = None,
        form: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        return await self.request("POST", url, json=json, form=form, headers=headers)

    async def put(
        self,
        url: str,
        *,
        json: dict[str, Any] | list[Any] | None = None,
        form: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        return await self.request("PUT", url, json=json, form=form, headers=headers)

    async def delete(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        return await self.request("DELETE", url, params=params, headers=headers)

    async def request(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        json: dict[str, Any] | list[Any] | None = None,
        form: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        # Async surface for author ergonomics; IPC itself is synchronous.
        result = http_proxy(
            method,
            url,
            params=params,
            json_body=json,
            form_body=form,
            headers=headers,
        )
        if not result.get("ok", True):
            raise RuntimeError(result.get("error") or "HTTP proxy failed")
        return result.get("body", result)


class StorageError(RuntimeError):
    """A storage call the host refused (unknown storage, read-only, bad query…)."""


class StorageClient:
    """The workspace storages this tool may use (``self.storage`` / ``ctx.storage``).

    Every call goes to the host, which applies the tool's Storage access setting.

        rows = self.storage.query("crm", "SELECT * FROM leads WHERE score > $min", {"min": 70})
        lead = self.storage.save("crm", "leads", {"name": "Asha", "score": 82})
        self.storage.save("crm", "leads", {"score": 90}, id="lead_1")   # update fields
        self.storage.get("crm", "leads", "lead_1")
        self.storage.delete("crm", "leads", "lead_1")
        crm = self.storage.use("crm"); crm.query("SELECT count() FROM leads")
    """

    def _call(self, op: str, **args: Any) -> Any:
        result = storage_call(op, args)
        if not result.get("ok"):
            raise StorageError(result.get("error") or "Storage call failed")
        return result.get("value")

    def list(self) -> Any:
        """The storages this tool may use, with their tables and fields."""
        return self._call("list")

    def query(self, storage: str, query: str, params: dict[str, Any] | None = None) -> Any:
        return self._call("query", storage=storage, query=query, params=params or {})

    def get(self, storage: str, table: str, id: str) -> Any:  # noqa: A002
        return self._call("get", storage=storage, table=table, id=id)

    def save(
        self, storage: str, table: str, record: dict[str, Any], id: str = ""  # noqa: A002
    ) -> Any:
        return self._call("save", storage=storage, table=table, record=record, id=id)

    def delete(self, storage: str, table: str, id: str) -> Any:  # noqa: A002
        return self._call("delete", storage=storage, table=table, id=id)

    def use(self, storage: str) -> "BoundStorage":
        return BoundStorage(self, storage)


class BoundStorage:
    """One storage by name: ``crm = self.storage.use("crm")``."""

    def __init__(self, client: StorageClient, name: str) -> None:
        self._client = client
        self.name = name

    def query(self, query: str, params: dict[str, Any] | None = None) -> Any:
        return self._client.query(self.name, query, params)

    def get(self, table: str, id: str) -> Any:  # noqa: A002
        return self._client.get(self.name, table, id)

    def save(self, table: str, record: dict[str, Any], id: str = "") -> Any:  # noqa: A002
        return self._client.save(self.name, table, record, id)

    def delete(self, table: str, id: str) -> Any:  # noqa: A002
        return self._client.delete(self.name, table, id)


class Context:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        # The same values under the name toolkits use (self.pv): org secrets and variables
        # the code names, plus the tool's own settings.
        self.pv = settings
        self.http = HttpClient()
        self.storage = StorageClient()


def emit_result(
    *, ok: bool, value: Any = None, error: str | None = None, trace: str | None = None
) -> None:
    rpc("RunResult", {"ok": ok, "value": value, "error": error, "trace": trace})
