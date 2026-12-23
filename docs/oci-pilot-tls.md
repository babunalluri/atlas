# OCI pilot — enable HTTPS (TLS)

The IP-only deployment (`http://137.23.61.107:3000`) works, but browsers treat it as
**non-secure**. Keycloak then logs:

> Non-secure context detected; cookies are not secured

That is expected until the app runs behind HTTPS with a real hostname.

## Prerequisites

1. A **DNS name** you control (Let's Encrypt does not issue certs for bare IPs).
2. Ports **80** and **443** open on the VM security list / firewall.
3. Three hostnames on the same parent domain (the API's `atlas_rt` sign-in
   cookie needs web and API to be same-site):
   - `pilot.example.com` → web (static React app, nginx)
   - `api.pilot.example.com` → backend (Atlas API, including `/auth/*` sign-in)
   - `auth.pilot.example.com` → Keycloak

## Steps (Caddy + Compose)

1. Copy the example files onto the VM (operator-owned — never blind rsync over
   live `docker-compose.pilot.yml`):

   ```bash
   cp infra/pilot/Caddyfile.example infra/pilot/Caddyfile
   cp docker-compose.pilot.tls.example.yml docker-compose.pilot.tls.yml
   ```

2. Edit `infra/pilot/Caddyfile` — replace `pilot.example.com`,
   `api.pilot.example.com` and `auth.pilot.example.com` with your domains.

3. Edit `docker-compose.pilot.tls.yml` — set backend `APP_PUBLIC_URL`,
   `API_PUBLIC_URL`, `CORS_ORIGINS`, Keycloak `KC_HOSTNAME`, and the web build
   args `VITE_API_URL`, `VITE_APP_URL`, `VITE_KEYCLOAK_ISSUER` to `https://…`
   URLs. The `VITE_*` values are compiled into the bundle, so rebuild `web`
   whenever they change.

4. Register the Keycloak redirect URI
   `https://api.pilot.example.com/auth/oidc/callback` (realm
   **Clients → atlas-web → Valid redirect URIs**).

5. Start Caddy in front of the stack:

   ```bash
   docker compose \
     -f docker-compose.yml \
     -f docker-compose.pilot.yml \
     -f docker-compose.pilot.tls.yml \
     up -d --build caddy web backend keycloak
   ```

6. Smoke test:

   ```bash
   curl -sf https://pilot.example.com/healthz
   curl -sf https://api.pilot.example.com/auth/config
   curl -sf https://auth.pilot.example.com/realms/atlas/.well-known/openid-configuration
   ```

## Notes

- Keep **backend** and **keycloak** off public ports; only Caddy needs public
  443 (it reaches them on the internal Docker network).
- After TLS, use `https://pilot.example.com` everywhere (bookmarks,
  `APP_PUBLIC_URL`) and `https://api.pilot.example.com` for the API
  (`API_PUBLIC_URL`, `VITE_API_URL`, OAuth redirect URI).
- Existing IP bookmarks will not share cookies with the HTTPS hostname.

See also [`oci-free-tier-pilot.md`](./oci-free-tier-pilot.md) §4 (TLS options).
