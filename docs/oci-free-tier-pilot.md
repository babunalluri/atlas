# OCI Always Free — pilot deployment

Run Atlas on a **single Oracle Cloud VM at $0/month** for non-production use:
internal demos and integration testing. **Not** for live customers or HA production — see
[`oci-deployment.md`](./oci-deployment.md) when you are ready to pay for managed
services.

## What you get for $0

| Resource | Always Free allowance | Pilot use |
| --- | --- | --- |
| **Compute** | Ampere A1 — **2 OCPU, 12 GB RAM** (home region) | One VM runs full `docker compose` stack |
| **Block storage** | **200 GB** total | Boot volume + Docker volumes |
| **Object Storage** | **20 GB** (Standard tier in home region) | Optional; MinIO in Compose is fine for pilot |
| **Load Balancer** | 1× Flexible LB @ **10 Mbps** | HTTPS front door (optional — see below) |
| **Egress** | First 10 TB/month free (most regions) | Usually enough for pilot traffic |

**Not included free:** managed PostgreSQL, OCI Cache (Redis), OKE worker pools.
The pilot self-hosts Postgres and Redis on the VM (same as local Compose).

**Extra cost (not OCI):** LLM API usage (OpenAI, Anthropic, etc.) when agents run.

> **Aug 2026 note:** Always Free Ampere is **2 OCPU / 12 GB** total. Size the
> VM to that limit in the OCI Console.

## Architecture (pilot)

```text
Internet
   │
   ▼
[ Always Free LB @ 10 Mbps ]   ← optional TLS termination
   │  or Caddy/nginx on VM :443
   ▼
VM (A1 Flex 2 OCPU / 12 GB)
   docker compose
   ├─ web          :3000
   ├─ backend      :7777
   ├─ keycloak     :8080
   ├─ postgres     (pgvector)
   ├─ redis
   ├─ minio        (documents)
   └─ sandbox-manager (+ sandbox-python image)
```

All services on one host. Acceptable for **pilot only**.

## Prerequisites

- OCI account (Always Free or Pay As You Go with free resources)
- Home region with Ampere capacity — **`ap-mumbai-1`** recommended for India
- Domain name (optional but recommended for Keycloak OIDC redirects)
- SSH key pair

## 1. Create the VM

1. **Compute → Instances → Create**
2. **Shape:** `VM.Standard.A1.Flex` — **2 OCPUs, 12 GB memory**
3. **Image:** Oracle Linux 9 or Ubuntu 22.04/24.04 (aarch64)
4. **Boot volume:** 50–100 GB (within 200 GB free cap)
5. **VCN:** allow inbound **22** (your IP), **80**, **443**; outbound all (or
   restrict later)
6. Assign a **public IPv4** (or use LB only)

Install Docker on the VM:

```bash
# Oracle Linux example
sudo dnf install -y docker-engine docker-compose-plugin git
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
# log out and back in
```

## 2. Clone and configure

```bash
git clone <your-atlas-repo-url> atlas
cd atlas
cp .env.example .env
```

Edit `.env` for the pilot host. Replace `pilot.example.com` with your domain
or public IP.

```bash
# Pilot — not production, but not local dev either
ENVIRONMENT=staging
LOG_LEVEL=INFO

# Public URLs (must match what browsers hit). Web and API must be same-site
# (e.g. pilot.example.com + api.pilot.example.com) for the sign-in cookie.
# docker-compose.pilot.yml turns these into the web build args
# (VITE_APP_URL / VITE_API_URL / VITE_KEYCLOAK_ISSUER) and the backend's
# APP_PUBLIC_URL / API_PUBLIC_URL / CORS_ORIGINS.
PUBLIC_WEB_URL=https://pilot.example.com
PUBLIC_AGENTOS_URL=https://api.pilot.example.com
PUBLIC_KEYCLOAK_ISSUER=https://auth.pilot.example.com/realms/atlas
BACKEND_URL=https://api.pilot.example.com

# Strong secrets — generate fresh values; never reuse dev defaults
POSTGRES_PASSWORD=<random>
POSTGRES_APP_PASSWORD=<random>
CREDENTIAL_ENCRYPTION_KEY=<fernet-key>
AUTH_KEYCLOAK_SECRET=<atlas-web client secret>   # backend KEYCLOAK_CLIENT_SECRET
SANDBOX_INTERNAL_TOKEN=<random>
REDIS_PASSWORD=<random>

# Keycloak — browser-facing issuer must match public URL
AUTH_ISSUER=https://auth.pilot.example.com/realms/atlas
AUTH_JWKS_URL=http://keycloak:8080/realms/atlas/protocol/openid-connect/certs
AUTH_AUDIENCE=atlas-web
# Optional: Keycloak IdP aliases for "Continue with Google / Microsoft"
# AUTH_SOCIAL_PROVIDERS=google,microsoft

# Redis (in-compose — not OCI Cache)
REDIS_URL=redis://:<REDIS_PASSWORD>@redis:6379/0

# Keep auth on
AUTH_DISABLED=false

# Outbound hosts that REST / MCP tools may call
REST_TOOL_ALLOWED_HOSTS=httpbin.org

# LLM keys as needed
OPENAI_API_KEY=
```

The web image has no runtime env: its URLs are compiled into the bundle from
the `PUBLIC_*` values above, so rebuild `web` whenever they change.

### Keycloak hostname

In `docker-compose.yml`, override Keycloak for production-like hostnames
(via Compose override file or env):

```yaml
# docker-compose.pilot.yml (example override — keep this file host-local; do not rsync)
services:
  keycloak:
    environment:
      KC_HOSTNAME: https://auth.pilot.example.com
      KC_HOSTNAME_STRICT: "true"
  backend:
    environment:
      TZ: Asia/Kolkata
      WEB_CONCURRENCY: "1"
      CORS_ORIGINS: ${PUBLIC_WEB_URL:?set PUBLIC_WEB_URL}
      APP_PUBLIC_URL: ${PUBLIC_WEB_URL}
      API_PUBLIC_URL: ${PUBLIC_AGENTOS_URL:?set PUBLIC_AGENTOS_URL}
  web:
    # Production image = nginx serving the static build on :3000 (no Node).
    # Plain `volumes: []` does NOT clear base bind mounts — use Compose
    # `!reset` (requires Compose >= 2.24):
    build:
      context: ./apps/web
      target: production
      args:
        VITE_API_URL: ${PUBLIC_AGENTOS_URL:?set PUBLIC_AGENTOS_URL}
        VITE_APP_URL: ${PUBLIC_WEB_URL:?set PUBLIC_WEB_URL}
        VITE_KEYCLOAK_ISSUER: ${PUBLIC_KEYCLOAK_ISSUER:?set PUBLIC_KEYCLOAK_ISSUER}
    volumes: !reset []
    command: !reset null
    environment: !reset {}
```

> **Use the production web image on the pilot.** The base `docker-compose.yml`
> `web` service is the Vite dev server (`npm run dev`, bind-mounted source) —
> fine on a laptop, wasteful on 2 OCPU / 12 GB. The pilot overlay must switch it
> to the nginx `production` target as above. Then rebuild and check web:
>
> ```bash
> docker compose -f docker-compose.yml -f docker-compose.pilot.yml up -d --build web
> docker exec atlas-web-1 wget -qO- http://127.0.0.1:3000/healthz   # expect ok
> docker inspect atlas-web-1 --format '{{json .Config.Cmd}}'  # expect ["nginx","-g","daemon off;"]
> ```
>
> Set `AUTH_KEYCLOAK_SECRET` in `.env` — base `docker-compose.yml` passes it to
> the backend as `KEYCLOAK_CLIENT_SECRET` and otherwise falls back to the dev
> placeholder `atlas-web-dev-secret-change-me`.

Register the Keycloak redirect URI `https://api.pilot.example.com/auth/oidc/callback`
(Clients → atlas-web → Valid redirect URIs).

## 3. Build sandbox image and start

```bash
docker compose --profile build-sandbox build sandbox-python
docker compose -f docker-compose.yml -f docker-compose.pilot.yml up -d --build
```

First boot runs migrations automatically (see `backend` command in Compose).

Check health:

```bash
docker compose ps
curl -sf http://localhost:7777/health
curl -sf -o /dev/null -w '%{http_code}\n' http://localhost:3000
```

## 4. Public access and TLS

**Option A — Always Free Load Balancer (recommended)**

- Host rules: `pilot.example.com` → VM :3000 (web), `api.pilot.example.com` →
  VM :7777 (backend), `auth.pilot.example.com` → VM :8080 (Keycloak). The web
  container serves static files only — it does **not** proxy the API.
- Terminate TLS on the LB with your certificate
- Point DNS for all three hosts → LB IP

**Option B — Caddy/nginx on the VM**

- Reverse proxy `:443` → `web:3000`, `api.*` → `backend:7777` and `auth.*` →
  `keycloak:8080` (see [`oci-pilot-tls.md`](./oci-pilot-tls.md))
- Use Let's Encrypt (Certbot or Caddy auto-TLS)
- Simpler; no LB quota used

For a quick IP-only smoke test (no TLS): use `http://<public-ip>:3000` (web) and
`http://<public-ip>:7777` (API) as `PUBLIC_WEB_URL` / `PUBLIC_AGENTOS_URL`,
adjust Keycloak `KC_HOSTNAME` accordingly, and set `AUTH_COOKIE_SECURE=false`
so the sign-in cookie works over plain HTTP — OIDC in browsers prefers HTTPS.

## 5. Post-deploy checklist

- [ ] Sign in via Keycloak (`admin@atlas.local` or provisioned user)
- [ ] Open workspace `/t/<tenant>/chat` — assigned teams load
- [ ] Run one sandbox Python tool (smoke test)
- [ ] Set `RATE_LIMITS_ENABLED=true` (default) — verify admin API responds
- [ ] Snapshot the boot volume (manual backup in OCI Console)

## Memory budget (~12 GB)

| Service | Rough RAM |
| --- | --- |
| Postgres | ~1 GB |
| Keycloak | ~1 GB |
| Backend (2 workers) | ~1–1.5 GB |
| Web (nginx, static files) | ~10–50 MB (**production** target); avoid the Vite dev server on Always Free |
| Redis | ~256 MB |
| MinIO + sandbox-manager | ~512 MB |
| OS + Docker | ~1 GB |

Total ≈ **5 GB** with production web — comfortable headroom for pilot. If
tight, stop unused services and set `WEB_CONCURRENCY=1`.

Set container `TZ=Asia/Kolkata` (Compose defaults this) so backend/web logs match
IST; the host timezone alone is not enough.

## Redis on pilot

Use **in-compose Redis** (`REDIS_URL=redis://:password@redis:6379/0`). Atlas
is compatible with OCI Cache when you upgrade — switch `REDIS_URL` to
`rediss://…` later with no code changes. See [`oci-deployment.md`](./oci-deployment.md).

## What to upgrade for production

| Pilot (free) | Production (paid) |
| --- | --- |
| Single VM + Compose | OKE or dedicated compute pool |
| Postgres on VM | OCI Database with PostgreSQL + pgvector |
| Redis on VM | OCI Cache (Redis) |
| MinIO on VM | Object Storage |
| Manual snapshots | Automated backups + restore drills |
| 10 Mbps LB | Higher bandwidth / WAF |
| `ENVIRONMENT=staging` | `ENVIRONMENT=production` + Vault secrets |
| Param Chart candle dumps (local/`DOCUMENT_BUCKET`) | Same bucket via **OCI Object Storage S3 Compatibility API** |

Estimated production floor: **~$200+/month** depending on scale — see
[`oci-deployment.md`](./oci-deployment.md).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Keycloak redirect loop | `AUTH_ISSUER`, `KC_HOSTNAME`, and browser URL must match |
| CORS errors | `CORS_ORIGINS` includes exact web origin |
| Scheduler silent | `REDIS_URL` must be real Redis (not `memory://`) when `ENVIRONMENT=staging` |
| OOM / slow VM | `docker stats`; use web `target: production` (not `npm run dev`); reduce workers |
| Ampere capacity error | Try another AD in home region or retry off-peak |

## Related docs

- [`oci-deployment.md`](./oci-deployment.md) — production OKE / managed services
- [`auth.md`](./auth.md) — Keycloak OIDC setup
- [`architecture.md`](./architecture.md) — platform overview
- [`sandbox-python-tools.md`](./sandbox-python-tools.md) — sandbox security model
