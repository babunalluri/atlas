from fastapi import HTTPException
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import ASGIApp

from app.auth.dependencies import clear_tenant_context, require_tenant
from app.auth.support import refusal as support_refusal
from app.core.settings import get_settings
from app.tenancy.context import TenantContext

READ_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
# Keys can't mint more keys or accounts: a leaked key must not outlive its own revocation.
KEY_MANAGEMENT_PREFIXES = ("/admin/api-keys", "/admin/service-accounts")


def api_key_refusal(context: TenantContext, method: str, path: str) -> str | None:
    """Why a request made with an API key is refused, or None to go on.

    Beyond this, a key goes through the same role checks as the person or service
    account it acts as.
    """
    if context.api_key_id is None:
        return None
    if context.read_only and method.upper() not in READ_METHODS:
        return "This API key is read only"
    if path.startswith(KEY_MANAGEMENT_PREFIXES) and method.upper() not in READ_METHODS:
        return "API keys can't manage API keys or service accounts"
    if context.principal_type == "service_account" and path.startswith("/api/me"):
        return "Service accounts have no personal settings"
    return None


class TenantAuthMiddleware(BaseHTTPMiddleware):
    """Authenticate requests and attach TenantContext before AgentOS handlers run."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        public_paths: set[str] | None = None,
    ) -> None:
        super().__init__(app)
        self.public_paths = public_paths or {
            "/health",
            "/docs",
            "/openapi.json",
            "/redoc",
            "/favicon.ico",
        }

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        path = request.url.path
        if (
            path in self.public_paths
            or path.startswith("/docs")
            or path.startswith("/public/tenants/")
            or path.startswith("/public/t/")
            or path.startswith("/public/webhooks/")
            or path.startswith("/public/email/")
            or path.startswith("/api/billing/webhooks/")
            or path.startswith("/admin/onboarding")
            or path.startswith("/internal/sandbox/")
            or path.startswith("/auth/")
            # The browser's OAuth leg for connected apps: checked by flow, state and cookie.
            or path in {"/api/integrations/start", "/api/integrations/callback"}
            # Test-only endpoints; mounted only in E2E mode (development and test).
            or (path.startswith("/e2e/") and get_settings().e2e_standins)
        ):
            return await call_next(request)

        settings = get_settings()
        try:
            context = await require_tenant(
                request,
                authorization=request.headers.get("authorization"),
                x_platform_tenant_id=request.headers.get("x-platform-tenant-id"),
                settings=settings,
            )
            request.state.tenant = context
            refusal = api_key_refusal(context, request.method, path) or support_refusal(
                context.support_session, request.method, path
            )
            if refusal is not None:
                clear_tenant_context(request)
                return JSONResponse(status_code=403, content={"detail": refusal})
            # Agno's own routes are not served at all (drop_agno_routes in
            # agent_os.py). This list stays as a second line of defence.
            private_agentos_prefixes = (
                "/sessions",
                "/memories",
                "/learnings",
                "/approvals",
                "/traces",
                "/schedules",
                "/agents/tenant-agent",
                "/teams/tenant-team",
                "/workflows/tenant-workflow",
            )
            if path.startswith(private_agentos_prefixes):
                return JSONResponse(status_code=404, content={"detail": "Not found"})
            # Builder / control-plane routes are for tenant admins only.
            # End users run assigned workflows via /api/workflows/available and
            # /t/{slug}/chat — not the admin catalogs.
            admin_only_prefixes = (
                "/metrics",
                "/evals",
                "/knowledge",
                "/database",
                "/service-accounts",
                "/admin/agents",
                "/admin/agent-assist",
                "/admin/tool-assist",
                "/admin/llms",
                "/admin/activities",
                "/admin/teams",
                "/admin/team-templates",
                "/admin/team-assist",
                "/admin/wings",
                "/admin/departments",
                "/admin/workflows",
                "/admin/tools",
                "/admin/users",
                "/admin/notifications",
                "/admin/alerts",
                "/admin/training",
                "/admin/impressions",
                "/admin/storages",
                "/admin/memory",
                "/admin/vault",
                "/admin/billing",
                "/admin/customers",
                "/admin/credentials",
                "/admin/channels",
                "/admin/knowledge",
                "/admin/integrations",
                "/admin/mcp",
                "/admin/public-api",
                "/admin/evals",
                "/admin/metrics",
                "/admin/schedules",
                "/admin/approvals",
                "/admin/traces",
                "/admin/service-accounts",
                "/admin/api-keys",
                "/admin/secrets-variables",
                "/admin/platform",
                "/api/admin/",
                "/api/approvals",
                "/api/knowledge",
            )
            # Builders reach the build areas; the routers re-check each endpoint
            # (people assignments inside them stay admin-only).
            builder_prefixes = (
                "/admin/agents",
                "/admin/agent-assist",
                "/admin/tool-assist",
                "/admin/llms",
                "/admin/teams",
                "/admin/team-templates",
                "/admin/team-assist",
                "/admin/wings",
                "/admin/departments",
                "/admin/workflows",
                "/admin/tools",
                "/admin/knowledge",
                "/admin/storages",
                "/admin/credentials",
                "/admin/secrets-variables",
                "/admin/memory/dropdown",
            )
            builder_ok = path.startswith(builder_prefixes) and context.can_build()
            # Everyone changes their own password (the route asks for the current one).
            own_account = path == "/admin/users/me/password"
            if (
                path.startswith(admin_only_prefixes)
                and not builder_ok
                and not own_account
                and not context.can_administer()
            ):
                clear_tenant_context(request)
                return JSONResponse(
                    status_code=403,
                    content={"detail": "Tenant administrator role required"},
                )
            # A feature a platform admin turned off for this organization.
            from app.organizations.features import OFF_MESSAGE, refused_feature, tenant_features

            switched_off = refused_feature(await tenant_features(context.tenant_id), path)
            if switched_off is not None:
                clear_tenant_context(request)
                return JSONResponse(
                    status_code=403,
                    content={"detail": OFF_MESSAGE.format(label=switched_off.label)},
                )
            # Do not clear ContextVar before streaming bodies finish; request tasks are isolated.
            return await call_next(request)
        except HTTPException as exc:
            clear_tenant_context(request)
            return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
