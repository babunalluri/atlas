"""Recreate the end-to-end test database.

    python -m app.e2e.database               drop and create it
    python -m app.e2e.database agno-schema   add Agno's schema (after the app role exists)

Drops and creates the database named in MIGRATION_DATABASE_URL. It refuses any
database whose name doesn't start with ``atlas_e2e``, and refuses to run unless
E2E mode is on, so it can't be pointed at real data by mistake.
"""

from __future__ import annotations

import asyncio
import sys
from urllib.parse import urlsplit, urlunsplit

import asyncpg  # type: ignore[import-untyped]

from app.core.settings import get_settings
from app.db.roles import APP_ROLE_NAME


def _target() -> tuple[str, str]:
    settings = get_settings()
    if not settings.e2e_standins:
        raise SystemExit("Refusing: E2E_STANDINS is not on")
    url = settings.effective_migration_database_url.replace("+asyncpg", "")
    parts = urlsplit(url)
    name = parts.path.lstrip("/")
    if not name.startswith("atlas_e2e"):
        raise SystemExit(f"Refusing: {name!r} is not an atlas_e2e* database")
    return url, name


async def recreate() -> None:
    url, name = _target()
    maintenance = urlunsplit(urlsplit(url)._replace(path="/postgres"))
    conn = await asyncpg.connect(maintenance)
    try:
        await conn.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await conn.execute(f'CREATE DATABASE "{name}"')
    finally:
        await conn.close()
    print(f"recreated {name}")


async def agno_schema() -> None:
    """Agno's tables live in schema ``ai``, owned by the app role (as in docker-init)."""
    url, _ = _target()
    conn = await asyncpg.connect(url)
    try:
        await conn.execute(f"CREATE SCHEMA IF NOT EXISTS ai AUTHORIZATION {APP_ROLE_NAME}")
    finally:
        await conn.close()


if __name__ == "__main__":
    asyncio.run(agno_schema() if sys.argv[1:] == ["agno-schema"] else recreate())
