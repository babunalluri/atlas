# Sign-in and accounts

Atlas is its own identity provider. There is no Keycloak, Clerk or other
identity server to run: the API holds the accounts and signs the tokens.

- Email and password, with password reset by email.
- **Continue with Google** and **Continue with Microsoft** (OpenID Connect,
  authorization code + PKCE), once their client id and secret are set.
- Admins add people. There is no self sign-up; a new person gets an invite
  link to choose a password, or signs in with Google or Microsoft.

## What is stored

All in Postgres, next to the rest of Atlas (migration `20261224_0012`):

| Table | Holds |
|---|---|
| `auth_users` | One row per person: email, display name, **Argon2id** password hash, home organization (`org_id` = `tenants.auth_org_id`), platform-admin flag, active flag, failed-login count and lockout. `id` is the `user_id` every membership and assignment points at. |
| `auth_external_identities` | Google / Microsoft accounts linked to a user (provider + subject). |
| `auth_sessions` | One row per signed-in device: how they signed in, browser, IP, idle and absolute expiry, and when and why it was revoked. |
| `auth_refresh_tokens` | Refresh tokens as SHA-256 hashes, one per rotation. |
| `auth_action_tokens` | Password-reset and invite links as SHA-256 hashes, single use. |
| `auth_signing_keys` | RS256 signing keys. The private half is encrypted with `CREDENTIAL_ENCRYPTION_KEY`; the public half is served at `/auth/jwks.json`. |

Plain passwords, refresh tokens and link tokens are never stored or logged.

## How a browser session works

```
Browser ── POST /auth/login ───────────▶ API: check password, open a session
        ◀── access token (JSON, 10 min) + atlas_rt cookie (httpOnly, Path=/auth)

Browser ── API calls with Authorization: Bearer <access token>
           every request also checks the token's session is still signed in

Browser ── POST /auth/refresh (cookie) ▶ new access token + new cookie
```

- The **access token** is an RS256 JWT (`iss` = `AUTH_ISSUER` or
  `API_PUBLIC_URL`, `aud` = `atlas`, `sub` = user id, `sid` = session id).
  The web app keeps it in memory only.
- The **refresh token** lives only in the `atlas_rt` cookie: httpOnly,
  SameSite=Lax, scoped to `/auth`, Secure outside development. Each use
  replaces it. Presenting a replaced one again (after a 20-second grace for
  two tabs refreshing at once) ends the whole session, because someone has
  copied it.
- Sessions expire after `AUTH_SESSION_IDLE_DAYS` (14) without use, and after
  `AUTH_SESSION_MAX_DAYS` (30) regardless.
- **Revocation is immediate.** Each API request looks up the token's session
  and user, so signing out, changing a password, disabling a user or "sign out
  other devices" stops their access tokens at once, not when they expire.
  Platform-admin and organization claims are also read from the database on
  each request, not trusted from the token.
- State-changing `/auth/*` calls need the `X-Atlas-Auth: 1` header. Browsers
  only send a custom header cross-site after a CORS preflight that
  `CORS_ORIGINS` allows, so other sites cannot drive these endpoints with the
  user's cookie.

### Endpoints

| | |
|---|---|
| `GET /auth/config` | Sign-in options: password, and which of Google / Microsoft are set up |
| `GET /auth/jwks.json` | Public keys for Atlas access tokens |
| `POST /auth/login` | Email + password |
| `POST /auth/refresh` | New access token from the cookie |
| `POST /auth/logout` | End this session |
| `GET /auth/oidc/start?provider=google\|microsoft&return_to=/path` | Leave for the provider |
| `GET /auth/oidc/callback` | Back from the provider |
| `POST /auth/password/forgot` | Email a reset link; answers the same whether or not the account exists |
| `POST /auth/password/check` | Is a reset / invite link still valid? |
| `POST /auth/password/reset` | Set a password from a link; ends every session of the account |
| `GET /auth/sessions` | Your signed-in devices |
| `DELETE /auth/sessions/{id}` | Sign one of your devices out |
| `POST /auth/sessions/revoke-others` | Sign out everywhere except here |

## Passwords

- Argon2id (time cost 3, 64 MiB, parallelism 4); 8 to 256 characters.
- After `AUTH_MAX_FAILED_LOGINS` (5) wrong passwords the account is locked
  for `AUTH_LOCKOUT_MINUTES` (15). Sign-in is also rate limited per IP and per
  account. An unknown email, a wrong password, a locked account and a
  disabled account all get the same answer, `Invalid username or password`,
  and take about the same time.
- **Forgot password** (in the sign-in dialog) emails a link that works once,
  for 30 minutes. Invite links last 7 days. Making a new link cancels the
  previous one of the same kind. The token is in the URL fragment
  (`/reset-password#token=…`) so it never reaches a server log.
- Links are emailed through the platform Resend key (`RESEND_API_KEY`). Without
  one, in development, the API logs the link (`auth_link_dev`), and admins can
  copy it from the user page.
- Signed-in users change their password under **Security** (next to Sign out).
  Their other devices are signed out.

## Google and Microsoft

Register a web application with each provider and set:

```
AUTH_GOOGLE_CLIENT_ID=...
AUTH_GOOGLE_CLIENT_SECRET=...
AUTH_MICROSOFT_CLIENT_ID=...
AUTH_MICROSOFT_CLIENT_SECRET=...
AUTH_MICROSOFT_TENANT=organizations   # or your Entra tenant id to allow only yours
```

The redirect URI is `${API_PUBLIC_URL}/auth/oidc/callback`, for example
`http://localhost:7777/auth/oidc/callback` locally. A button appears in the
sign-in dialog once both values for a provider are set.

The ID token's signature, issuer, audience, expiry and nonce are checked
against the provider's published keys. Then the outside account is matched to
an Atlas user:

1. one already linked to it, else
2. the Atlas user with the same email, **only when the provider vouches for
   the email**:
   - Google: `email_verified` is true.
   - Microsoft: the `xms_edov` claim, or a work account whose sign-in name
     (UPN) is that email. Entra only allows sign-in names on domains the
     tenant has verified, unlike the editable `mail` attribute. Personal
     Microsoft accounts and guest (`#EXT#`) accounts never match by email.

Nobody is created by Google or Microsoft sign-in; when there is no match the
dialog says the account isn't set up (`?error=no_account`). Once linked, the
outside account keeps working even if its email later changes.

## Roles

The role comes from the person's **membership** in the workspace (tenant):
`tenant_admin`, `end_user`, `support_l1`, `support_l2`. `platform_admin` is a
flag on the account. A deactivated membership drops to `end_user`. Every
check is made on the server; the web app only hides what you cannot use.

## Managing accounts

Admins use **Users** in the admin app:

- **Create**: with a password, or leave it blank to get an invite link (also
  emailed when email is set up).
- **Sign-in link**: a fresh one-time link for someone who forgot their
  password or never set one.
- **Deactivate**: in their home workspace this disables the account and ends
  every session.
- **Delete**: removes the membership; in their home workspace it also
  removes the account.
- Platform administrators cannot be edited or reset from a workspace.

From the command line (in `apps/backend/src`, or `docker compose exec backend`):

```bash
python -m app.auth.cli create-user ops@acme.test --org org_demo_acme --name "Acme Ops"
python -m app.auth.cli create-user you@example.com --org org_demo_acme --platform-admin
python -m app.auth.cli create-user new@acme.test --org org_demo_acme --no-password  # prints an invite link
python -m app.auth.cli set-password ops@acme.test
python -m app.auth.cli invite-link ops@acme.test
python -m app.auth.cli rotate-key          # start signing with a new key
python -m app.auth.cli seed-dev            # demo accounts, development only
```

Passwords are prompted for (or read from `ATLAS_PASSWORD`), never passed as
arguments.

**Key rotation**: `rotate-key` retires the current key and starts a new one.
Tokens signed with the retired key keep working for two hours, longer than
any access token lives.

### Local demo accounts

`docker compose up` runs `seed-dev` after migrations:

| Email | Password | |
|---|---|---|
| `admin@atlas.local` | `atlas-admin` | platform admin |
| `ops@acme.atlas.local` | `atlas-acme` | Acme Corp tenant admin |

They are created only when missing, and only with `ENVIRONMENT=development`.

## Moving off Keycloak

Export the realm with users (Keycloak admin console → Realm settings →
Partial export, or `kc.sh export --realm atlas --users realm_file`) and import
it:

```bash
python -m app.auth.cli import-keycloak atlas-realm-export.json
```

- User ids are kept, so memberships, assignments and history stay attached.
- Keycloak's PBKDF2 password hashes are kept and checked once; on the first
  successful sign-in they are replaced with Argon2id. People keep their
  passwords.
- `org_id` and `platform_admin` come from the user attributes (or the first
  group). Users without a password are listed; send them an invite link.
- Existing emails are skipped, so the import can be re-run.

Then remove the old `KEYCLOAK_*`, `AUTH_JWKS_URL`, `AUTH_PROVIDER` and
`AUTH_SOCIAL_PROVIDERS` settings; Atlas ignores them. Re-register the Google /
Microsoft redirect URI as above, since it now points at the API rather than
Keycloak.

## Local development without sign-in

`AUTH_DISABLED=true` on the API and `VITE_DEV_AUTH=true` on the web skip
sign-in entirely and use `x-dev-tenant-id`, `x-dev-user-id` and `x-dev-role`
headers. Never in shared environments: the API refuses `AUTH_DISABLED`
outside development.
