import os
import uuid
from collections.abc import AsyncIterator

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

os.environ.setdefault("AUTH_DISABLED", "true")
os.environ.setdefault("ENVIRONMENT", "test")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("CREDENTIAL_ENCRYPTION_KEY", "dev-only-change-me-please-32b")
os.environ.setdefault("REDIS_URL", "memory://")
os.environ.setdefault("DOCUMENT_BUCKET", "")
os.environ["IDENTITY_INVITE_ENABLED"] = "false"

from app.core.rate_limit import limiter
from app.core.settings import get_settings
from app.db.models import Base, Role, Tenant
from app.main import app
from app.tenancy.context import TenantContext

get_settings.cache_clear()


@pytest_asyncio.fixture
async def engine():
    eng = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with eng.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    yield eng
    await eng.dispose()


@pytest_asyncio.fixture
async def session(engine) -> AsyncIterator[AsyncSession]:
    factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)
    async with factory() as session:
        tenant = Tenant(
            id=uuid.UUID("11111111-1111-1111-1111-111111111111"),
            auth_org_id="org_demo_acme",
            slug="acme",
            name="Acme Corp",
            branding={"primaryColor": "#0f766e"},
        )
        other = Tenant(
            id=uuid.UUID("22222222-2222-2222-2222-222222222222"),
            auth_org_id="org_demo_globex",
            slug="globex",
            name="Globex Inc",
            branding={},
        )
        session.add_all([tenant, other])
        await session.commit()
        yield session


@pytest.fixture(autouse=True)
def _fresh_rate_limits():
    """Each test starts with empty in-memory rate buckets (they are per process)."""
    limiter.clear()
    yield
    limiter.clear()


@pytest.fixture(autouse=True)
def _fresh_settings():
    """Settings a test read from its own environment don't carry into the next test."""
    from app.core.settings import get_settings

    yield
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
def _fresh_organization_features():
    """Each test reads organization feature switches from its own database."""
    from app.organizations.features import forget

    forget()
    yield
    forget()


@pytest.fixture
def tenant_a() -> TenantContext:
    return TenantContext(
        tenant_id=uuid.UUID("11111111-1111-1111-1111-111111111111"),
        user_id="user-a",
        role=Role.tenant_admin,
        auth_org_id="org_demo_acme",
    )


@pytest.fixture
def tenant_b() -> TenantContext:
    return TenantContext(
        tenant_id=uuid.UUID("22222222-2222-2222-2222-222222222222"),
        user_id="user-b",
        role=Role.tenant_admin,
        auth_org_id="org_demo_globex",
    )


@pytest_asyncio.fixture
async def client() -> AsyncIterator[AsyncClient]:
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac


@pytest_asyncio.fixture
async def own_auth(monkeypatch):
    """Real sign-in (AUTH_DISABLED off) against a fresh SQLite database.

    Yields the session factory; the Acme tenant (org_demo_acme) exists.
    """
    from sqlalchemy import event

    from app.auth import tokens

    eng = create_async_engine("sqlite+aiosqlite:///:memory:")

    @event.listens_for(eng.sync_engine, "connect")
    def _foreign_keys(dbapi_connection, _record):
        # Postgres enforces foreign keys; make SQLite do the same here.
        dbapi_connection.execute("PRAGMA foreign_keys=ON")

    async with eng.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(eng, expire_on_commit=False, class_=AsyncSession)
    async with factory() as db:
        db.add(
            Tenant(
                id=uuid.UUID("11111111-1111-1111-1111-111111111111"),
                auth_org_id="org_demo_acme",
                slug="acme",
                name="Acme Corp",
                branding={},
            )
        )
        await db.commit()
    for target in (
        "app.db.session.SessionFactory",
        "app.auth.dependencies.SessionFactory",
        "app.agent_runtime.agent_os.SessionFactory",
    ):
        monkeypatch.setattr(target, factory)
    monkeypatch.setenv("AUTH_DISABLED", "false")
    monkeypatch.setenv("API_PUBLIC_URL", "https://api.example.test")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    get_settings.cache_clear()
    tokens.reset_key_cache()
    yield factory
    tokens.reset_key_cache()
    get_settings.cache_clear()
    await eng.dispose()
