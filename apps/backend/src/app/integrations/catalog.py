"""The connected apps Atlas offers: their OAuth endpoints, scopes and agent tools.

The catalogue is code, not data: endpoints and API hosts are fixed here so no
workspace setting can point a token at another host. A workspace chooses which
of these its people may connect (``IntegrationSettings.enabled_keys``) and may
add scoped connections with their own scopes or OAuth app.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

from app.core.settings import Settings

Category = Literal["communication", "productivity"]


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    description: str
    approval: bool = False
    # Scopes, any one of which lets this tool work (shown to admins; Atlas doesn't block).
    needs: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class IntegrationSpec:
    key: str
    name: str
    provider: Literal["google", "microsoft", "linkedin"]
    category: Category
    description: str
    authorize_url: str
    token_url: str
    revoke_url: str | None
    # Always requested: needed to know which account was linked.
    required_scopes: tuple[str, ...]
    default_scopes: tuple[str, ...]
    scope_options: tuple[tuple[str, str], ...]
    presets: tuple[tuple[str, tuple[str, ...]], ...]
    tools: tuple[ToolSpec, ...]
    pkce: bool = True
    extra_authorize: dict[str, str] = field(default_factory=dict)
    # Hosts the tools may call with this integration's token.
    api_hosts: tuple[str, ...] = ()

    def preset_scopes(self, name: str) -> tuple[str, ...] | None:
        return next((scopes for label, scopes in self.presets if label == name), None)

    @property
    def allowed_scopes(self) -> set[str]:
        return {scope for scope, _ in self.scope_options} | set(self.required_scopes)


GMAIL = "https://www.googleapis.com/auth/gmail"

CATALOG: tuple[IntegrationSpec, ...] = (
    IntegrationSpec(
        key="gmail",
        name="Gmail",
        provider="google",
        category="communication",
        description="Search, read and send email from a Google account.",
        authorize_url="https://accounts.google.com/o/oauth2/v2/auth",
        token_url="https://oauth2.googleapis.com/token",  # noqa: S106
        revoke_url="https://oauth2.googleapis.com/revoke",
        required_scopes=("openid", "email"),
        default_scopes=(f"{GMAIL}.readonly", f"{GMAIL}.send"),
        scope_options=(
            (f"{GMAIL}.readonly", "Read email"),
            (f"{GMAIL}.send", "Send email"),
            (f"{GMAIL}.compose", "Create drafts and send"),
            (f"{GMAIL}.modify", "Read, label and archive email"),
        ),
        presets=(
            ("Read only", (f"{GMAIL}.readonly",)),
            ("Read and send", (f"{GMAIL}.readonly", f"{GMAIL}.send")),
            ("Full mailbox", (f"{GMAIL}.modify", f"{GMAIL}.send")),
        ),
        tools=(
            ToolSpec(
                "gmail_search",
                "Search the mailbox with Gmail search syntax.",
                needs=(f"{GMAIL}.readonly", f"{GMAIL}.modify"),
            ),
            ToolSpec(
                "gmail_read",
                "Read one email by its id.",
                needs=(f"{GMAIL}.readonly", f"{GMAIL}.modify"),
            ),
            ToolSpec(
                "gmail_send",
                "Send an email (asks for approval first).",
                approval=True,
                needs=(f"{GMAIL}.send", f"{GMAIL}.compose", f"{GMAIL}.modify"),
            ),
        ),
        extra_authorize={"access_type": "offline", "prompt": "consent"},
        api_hosts=("gmail.googleapis.com", "openidconnect.googleapis.com"),
    ),
    IntegrationSpec(
        key="outlook",
        name="Outlook",
        provider="microsoft",
        category="productivity",
        description="Mail, calendar and OneDrive files from a Microsoft 365 or Outlook account.",
        authorize_url="https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize",
        token_url="https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token",  # noqa: S106
        revoke_url=None,  # Microsoft has no token revocation endpoint.
        required_scopes=("openid", "email", "offline_access", "User.Read"),
        default_scopes=("Mail.Read", "Mail.Send", "Calendars.ReadWrite", "Files.Read"),
        scope_options=(
            ("Mail.Read", "Read email"),
            ("Mail.ReadWrite", "Read and organise email"),
            ("Mail.Send", "Send email"),
            ("Calendars.Read", "Read the calendar"),
            ("Calendars.ReadWrite", "Read and create events"),
            ("Files.Read", "Read OneDrive files"),
            ("Files.ReadWrite", "Read and write OneDrive files"),
        ),
        presets=(
            ("Mail only", ("Mail.Read", "Mail.Send")),
            ("Calendar only", ("Calendars.ReadWrite",)),
            (
                "Mail, calendar and files",
                ("Mail.Read", "Mail.Send", "Calendars.ReadWrite", "Files.Read"),
            ),
        ),
        tools=(
            ToolSpec(
                "outlook_search_mail",
                "Search or list recent email.",
                needs=("Mail.Read", "Mail.ReadWrite"),
            ),
            ToolSpec(
                "outlook_read_mail",
                "Read one email by its id.",
                needs=("Mail.Read", "Mail.ReadWrite"),
            ),
            ToolSpec(
                "outlook_send_mail",
                "Send an email (asks for approval first).",
                approval=True,
                needs=("Mail.Send",),
            ),
            ToolSpec(
                "outlook_list_events",
                "List calendar events in the coming days.",
                needs=("Calendars.Read", "Calendars.ReadWrite"),
            ),
            ToolSpec(
                "outlook_create_event",
                "Create a calendar event (asks for approval first).",
                approval=True,
                needs=("Calendars.ReadWrite",),
            ),
            ToolSpec(
                "outlook_list_files",
                "List files in a OneDrive folder.",
                needs=("Files.Read", "Files.ReadWrite"),
            ),
        ),
        api_hosts=("graph.microsoft.com",),
    ),
    IntegrationSpec(
        key="linkedin",
        name="LinkedIn",
        provider="linkedin",
        category="communication",
        description="Post to LinkedIn as the person, or as a company page they administer.",
        authorize_url="https://www.linkedin.com/oauth/v2/authorization",
        token_url="https://www.linkedin.com/oauth/v2/accessToken",  # noqa: S106
        revoke_url="https://www.linkedin.com/oauth/v2/revoke",
        required_scopes=("openid", "profile", "email"),
        default_scopes=("w_member_social",),
        scope_options=(
            ("w_member_social", "Post as the person"),
            ("r_organization_social", "Read company page posts"),
            ("w_organization_social", "Post as a company page"),
            ("rw_organization_admin", "Manage company pages"),
        ),
        presets=(
            ("Personal posting", ("w_member_social",)),
            (
                "Company pages",
                ("w_member_social", "r_organization_social", "w_organization_social"),
            ),
        ),
        tools=(
            ToolSpec("linkedin_profile", "The connected person's LinkedIn profile."),
            ToolSpec(
                "linkedin_create_post",
                "Publish a post (asks for approval first).",
                approval=True,
                needs=("w_member_social", "w_organization_social"),
            ),
        ),
        # LinkedIn's PKCE is for native apps only; web apps use the client secret.
        pkce=False,
        api_hosts=("api.linkedin.com",),
    ),
)

BY_KEY: dict[str, IntegrationSpec] = {spec.key: spec for spec in CATALOG}
CATEGORIES: tuple[Category, ...] = ("communication", "productivity")


def get_spec(key: str) -> IntegrationSpec | None:
    return BY_KEY.get(key)


def shared_client(spec: IntegrationSpec, settings: Settings) -> tuple[str, str] | None:
    """The platform's shared OAuth app for an integration, if one is configured."""
    if spec.provider == "google":
        pair = (settings.auth_google_client_id, settings.auth_google_client_secret)
    elif spec.provider == "microsoft":
        pair = (settings.auth_microsoft_client_id, settings.auth_microsoft_client_secret)
    else:
        pair = (
            settings.integrations_linkedin_client_id,
            settings.integrations_linkedin_client_secret,
        )
    client_id, secret = pair[0].strip(), pair[1].get_secret_value().strip()
    return (client_id, secret) if client_id and secret else None


def endpoint(spec: IntegrationSpec, url: str, settings: Settings) -> str:
    tenant = settings.integrations_microsoft_tenant.strip() or "common"
    if not all(char.isalnum() or char in "-." for char in tenant):
        tenant = "common"
    return url.replace("{tenant}", tenant)
