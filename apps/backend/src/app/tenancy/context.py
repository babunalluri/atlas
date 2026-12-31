import uuid
from contextvars import ContextVar, Token
from dataclasses import dataclass, field

from app.db.models import Role


@dataclass(frozen=True, slots=True)
class TenantContext:
    tenant_id: uuid.UUID
    user_id: str
    role: Role
    auth_org_id: str
    scopes: tuple[str, ...] = field(default_factory=tuple)
    principal_type: str = "user"
    verified_end_user_id: uuid.UUID | None = None
    verified_email: str | None = None
    # The signed-in session (``sid``) behind a browser access token.
    session_id: str | None = None
    # Set when the request came with an API key (personal or a service account's).
    api_key_id: uuid.UUID | None = None
    # A read-only key: GET requests only.
    read_only: bool = False
    # A platform admin signed in as this person through Support Mode.
    support_session: bool = False

    def can_administer(self) -> bool:
        return self.role in {Role.platform_admin, Role.tenant_admin} or self.has_scope(
            "agent_os:admin"
        )

    def can_build(self) -> bool:
        """Builds the AI workspace: admins, and builders (people or service accounts)."""
        return self.can_administer() or (
            self.principal_type in {"user", "service_account"} and self.role == Role.builder
        )

    def can_approve(self) -> bool:
        return self.can_administer()

    @property
    def support_level(self) -> int | None:
        """1 or 2 for support desk users, else None. Admins are not support users."""
        if self.principal_type != "user":
            return None
        return {Role.support_l1: 1, Role.support_l2: 2}.get(self.role)

    def can_support(self) -> bool:
        """Can open the Support Tickets desk (admins and both support levels)."""
        return self.can_administer() or self.support_level is not None

    def has_scope(self, required: str) -> bool:
        return "agent_os:admin" in self.scopes or "*" in self.scopes or required in self.scopes

    @property
    def is_verified_end_user(self) -> bool:
        return self.verified_end_user_id is not None


_tenant_context: ContextVar[TenantContext | None] = ContextVar("tenant_context", default=None)


def set_tenant_context(context: TenantContext) -> Token[TenantContext | None]:
    return _tenant_context.set(context)


def reset_tenant_context(token: Token[TenantContext | None]) -> None:
    _tenant_context.reset(token)


def current_tenant() -> TenantContext:
    context = _tenant_context.get()
    if context is None:
        raise RuntimeError("Tenant context is not initialized")
    return context


def current_tenant_or_none() -> TenantContext | None:
    return _tenant_context.get()
