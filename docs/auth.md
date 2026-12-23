# Atlas authentication

Atlas staff identity is any **OIDC** provider that issues JWTs Atlas can verify via
JWKS. Claims stay stable so tenant RBAC does not change.

## Chosen architecture

| Layer | Choice | Why |
| --- | --- | --- |
| **Identity (IdP)** | **Keycloak** (Apache 2.0, self-hosted) | Free forever on OCI/local; orgs/groups; OIDC; Admin UI for users/invites |
| **Web session** | **Atlas API `/auth/*`** (backend-for-frontend) | Static React app holds no client secret; refresh token in an httpOnly cookie |
| **API trust** | FastAPI JWKS verify | RS256 + issuer/audience — point at Keycloak |
| **Edge / API gateway** | **Optional Traefik or Apache APISIX** | TLS, routing, rate limits only — **not** a user database |
| **Customer chat OTP / PATs** | Unchanged | Never went through staff IdP |

Do **not** use an API gateway alone as an identity provider: Kong/Traefik/APISIX
do not give you signup, orgs, or invites. Put Keycloak (or Zitadel) behind the
gateway if you want one public entrypoint.

```text
Browser (React SPA) → (optional Traefik) → Atlas API /auth/*
                ↓ password grant or OIDC code + PKCE
            Keycloak
                ↓ access JWT (org_id, org_role, platform_admin, …)
            Atlas API (JWKS verify) → tenants.auth_org_id / memberships
```

`tenants.auth_org_id` is the **external org id** string (Keycloak group/org id
such as `org_demo_acme`).

## Local Compose

```bash
docker compose up -d keycloak postgres redis backend web
# Keycloak admin: http://localhost:8080  (admin / admin)
# Realm: atlas  · Client: atlas-web  · Login theme: atlas (Atlas-branded UI)
```

Default seed users (dev only — change in prod):

| User | Password | Org claim |
| --- | --- | --- |
| `admin@atlas.local` | `atlas-admin` | platform admin |
| `ops@acme.atlas.local` | `atlas-acme` | `org_demo_acme` |

## Environment

```bash
AUTH_PROVIDER=oidc
AUTH_ISSUER=http://localhost:8080/realms/atlas
AUTH_JWKS_URL=http://localhost:8080/realms/atlas/protocol/openid-connect/certs
AUTH_AUDIENCE=atlas-web
KEYCLOAK_ADMIN_URL=http://localhost:8080
# KEYCLOAK_ADMIN / KEYCLOAK_ADMIN_PASSWORD — see `.env.example`
# Browser sign-in (API /auth/*, confidential client)
KEYCLOAK_CLIENT_ID=atlas-web
KEYCLOAK_CLIENT_SECRET=<from Keycloak client>   # alias: AUTH_KEYCLOAK_SECRET
API_PUBLIC_URL=http://localhost:7777   # OIDC redirect = API_PUBLIC_URL/auth/oidc/callback
APP_PUBLIC_URL=http://localhost:3000   # web origin to return to after sign-in
CORS_ORIGINS=http://localhost:3000     # must include the web origin
AUTH_SOCIAL_PROVIDERS=google,microsoft # Keycloak IdP aliases shown as buttons
# AUTH_COOKIE_SECURE=true              # optional override (default: Secure outside development)

# Web (Vite, compiled into the bundle at build time)
VITE_API_URL=http://localhost:7777
VITE_APP_URL=http://localhost:3000
VITE_KEYCLOAK_ISSUER=http://localhost:8080/realms/atlas
```

Set `AUTH_DISABLED=false` and `VITE_DEV_AUTH=false` for real OIDC locally.
`VITE_DEV_AUTH=true` skips sign-in and sends `x-dev-*` headers
(`VITE_DEV_TENANT_ID`, `VITE_DEV_USER_ID`, `VITE_DEV_ROLE`); it only works with
backend `AUTH_DISABLED=true` and never belongs in shared environments.

**Compose split-horizon:** browsers use `localhost:8080` (authorization + `iss`);
the backend talks to Keycloak via `KEYCLOAK_ADMIN_URL`
(`http://keycloak:8080` in Compose) for token exchange. `KC_HOSTNAME=localhost`
keeps token `iss` aligned with `AUTH_ISSUER`.

**Session model:** the web app is a static bundle and cannot keep a client
secret, so sign-in lives in the API:

| Endpoint | Purpose |
| --- | --- |
| `GET /auth/config` | Sign-in options (password + `AUTH_SOCIAL_PROVIDERS`) |
| `POST /auth/login` | Username + password (Direct Access Grants) |
| `GET /auth/oidc/start?provider=google\|microsoft&return_to=…` | Authorization code + PKCE redirect to Keycloak (`kc_idp_hint`) |
| `GET /auth/oidc/callback` | Code exchange, then back to `APP_PUBLIC_URL` |
| `POST /auth/refresh` | New access token from the refresh cookie |
| `POST /auth/logout` | End the Keycloak session, clear the cookie |

The refresh token lives in an httpOnly cookie `atlas_rt` scoped to
`Path=/auth` (`SameSite=Lax`, `Secure` outside development). The browser keeps
only the short-lived access token in memory and renews it via `/auth/refresh`.
State-changing `/auth` calls require the header `X-Atlas-Auth: 1`, which forces a
CORS preflight against `CORS_ORIGINS` (CSRF defence). Web and API must be
**same-site** (e.g. `pilot.example.com` and `api.pilot.example.com`) so the
cookie is sent with `credentials: 'include'`.

Access tokens must include `org_id`,
`org_role`, `platform_admin` (optional), `email` (for invite binding), and
audience `atlas-web` (realm client mappers in `infra/keycloak/atlas-realm.json`).

**Sign in:** Atlas opens a modal on the home page and posts username/password to
`POST /auth/login`, which exchanges them for tokens via Keycloak **Direct Access
Grants** (Resource Owner Password Credentials) using the confidential client.
The browser does **not** redirect to Keycloak’s hosted login for the happy path. **Forgot Password?** still uses
Keycloak’s reset URL (`…/login-actions/reset-credentials`). Client `atlas-web`
must have Direct Access Grants enabled (set in `atlas-realm.json`; on an
existing volume, enable it in Admin → Clients → atlas-web, or Atlas can PATCH
it via the Admin API).

**Continue with Google / Microsoft:** buttons come from `AUTH_SOCIAL_PROVIDERS`
(default `google,microsoft`) — each value is a Keycloak identity-provider alias.
Configure those IdPs in the realm (Identity providers → Google / Microsoft) with
your Google and Microsoft Entra client credentials, and add
`API_PUBLIC_URL/auth/oidc/callback` to **Clients → atlas-web → Valid redirect
URIs**. The flow goes `/auth/oidc/start` → Keycloak (`kc_idp_hint`) → provider →
`/auth/oidc/callback` → `APP_PUBLIC_URL`.

**Branded login UI:** custom theme `atlas` in `infra/keycloak/themes/` (Atlas fonts/colors;
see [Keycloak themes](https://www.keycloak.org/ui-customization/themes)). Fresh Compose imports
set it automatically. On an existing `keycloak_data` volume, choose **Realm settings → Themes →
Login/Account = atlas** once.

`org_id` / `org_role` mappers aggregate **user and group** attributes. Put staff
in the org group matching `tenants.auth_org_id` (for `org_id`). Set `org_role` on
the **user** (`org:admin` / `org:member`) — Atlas picks the most privileged role
if multiple values appear. Optional `platform_admin=true` for platform operators.

In Keycloak Admin → Realm settings → User profile, set unmanaged attribute
policy to **Enabled** so `org_id` / `org_role` / `platform_admin` can be edited
on users.

Sign-out (`POST /auth/logout`) revokes the refresh token at Keycloak’s logout
endpoint so the SSO session ends — not only the `atlas_rt` cookie.

If you already imported the realm before mapper updates, either delete the
`keycloak_data` volume and re-import, or add the mappers manually in the Admin UI.

## Tenant handover (email + password)

Super Admin provisions a tenant with **owner email + password**. Atlas:

1. Ensures a Keycloak group named after `tenants.auth_org_id` with attribute
   `org_id` (same shape as `org_demo_acme` / `org_demo_globex` in
   `infra/keycloak/atlas-realm.json`).
2. Creates the Keycloak user (username=email, enabled, email verified locally)
   with that password (`temporary=false`).
3. Puts the user in the org group with `org_role=org:admin` (never
   `platform_admin`).
4. Creates an Atlas `memberships` row as `tenant_admin` and assigns domain
   starter teams to the **owner’s** Keycloak `sub`.

**Existing tenants without an owner** (created before owner email was required):
Super Admin → Tenants → **Edit**. Set owner email + password. Atlas creates the
Keycloak user in that tenant’s org group (`org_id` = `auth_org_id`,
`org_role=org:admin`) and a `tenant_admin` membership. The Owner column shows **—** until you do this. Changing to a new unused
email creates another owner; an email that already exists in Keycloak returns
409 (it will not steal another org’s user).

Org owners create additional users the same way (email + password + role), and
can **Edit** existing people (display name, email, role, optional password).
Atlas updates Keycloak `org_role` (`org:admin` / `org:member`) and the Atlas
membership. Email changes update Keycloak username/email when unique (409 if
taken). Passwords live only in Keycloak — never in Atlas Postgres or logs.
Platform administrators cannot be edited or have their password reset from a
tenant workspace.

**Passwords:** Super Admin sets an owner password from **Edit tenant**. Tenant
admins set or reset passwords from **Edit user**. Keycloak login still has
**Forgot Password?** — that email is sent by Keycloak SMTP, which is **not
configured in local Compose**, so the email reset will not arrive until you
add SMTP in the Keycloak Admin console.

Pending-invite memberships remain available behind `IDENTITY_INVITE_ENABLED=true`
but are not the Users CTA.

## OCI

Run Keycloak as an OKE Deployment (or the [Keycloak Operator](https://www.keycloak.org/operator/installation)),
Postgres for Keycloak separate from Atlas DB, private NetworkPolicy, public only
via Traefik/LB. See [`oci-deployment.md`](./oci-deployment.md).

## Cost

| | SaaS B2B IdP | Keycloak self-hosted |
| --- | --- | --- |
| License | ~$100+/mo | **$0** |
| Ops | Low | You run the pod + backups |
| Data residency | Vendor SaaS | Your OCI tenancy |

## Alternatives (same Atlas JWT contract)

- **Zitadel** — also strong for multi-tenant OIDC
- **Authentik** — fine IdP, slightly different org model
- Homegrown password auth — possible but higher security risk; not recommended
  as the first cut when Keycloak is free
