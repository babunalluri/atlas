#!/usr/bin/env bash
# Start the Atlas API for the end-to-end suite, on a fresh database.
#
# Every run: drop and create the atlas_e2e database, migrate, seed the fixed test
# accounts, then serve on E2E_API_PORT with E2E_STANDINS on. In that mode every
# outside service is a stand-in and the process can't reach the network.
#
# Needs a local Postgres with pgvector, reached as a superuser:
#   E2E_PG_HOSTPORT    host:port            (default localhost:5432, docker compose)
#   E2E_PG_SUPERUSER   superuser name       (default agent_saas)
#   E2E_PG_SUPERPASS   superuser password   (default agent_saas_dev; may be empty)
#   E2E_PG_APP_PASSWORD password for the agent_saas_app role. The role is shared by
#                      every database on the server: use the password it already has.
#   ATLAS_PYTHON       Python with the backend installed (default python3)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
run_dir="$here/../.run"
mkdir -p "$run_dir/uploads"

hostport="${E2E_PG_HOSTPORT:-localhost:5432}"
superuser="${E2E_PG_SUPERUSER:-agent_saas}"
superpass="${E2E_PG_SUPERPASS-agent_saas_dev}"
app_password="${E2E_PG_APP_PASSWORD:-${superpass:-agent_saas_dev}}"
python="${ATLAS_PYTHON:-python3}"
api_port="${E2E_API_PORT:-7810}"
web_port="${E2E_WEB_PORT:-3110}"
super_auth="$superuser${superpass:+:$superpass}"

export ENVIRONMENT=development
export E2E_STANDINS=true
export E2E_COVERAGE_FILE="$run_dir/api-coverage.jsonl"
export MIGRATION_DATABASE_URL="postgresql+asyncpg://$super_auth@$hostport/atlas_e2e"
export DATABASE_URL="postgresql+asyncpg://agent_saas_app:$app_password@$hostport/atlas_e2e"
export AGNO_DATABASE_URL="postgresql+psycopg://agent_saas_app:$app_password@$hostport/atlas_e2e"
export POSTGRES_APP_PASSWORD="$app_password"
export CREDENTIAL_ENCRYPTION_KEY="e2e-only-credential-key-32-bytes!"
export REDIS_URL="memory://"
export RATE_LIMIT_PER_MINUTE=100000
# Scheduled runs happen for real; a short poll keeps tests waiting little.
export SCHEDULER_ENABLED=true
export SCHEDULER_POLL_SECONDS=2
export DOCUMENT_UPLOAD_DIR="$run_dir/uploads"
export API_PUBLIC_URL="http://localhost:$api_port"
export APP_PUBLIC_URL="http://localhost:$web_port"
export CORS_ORIGINS="http://localhost:$web_port"
# Answered by the stand-ins; never a real key.
export OPENAI_API_KEY="sk-e2e-standin"
export RESEND_API_KEY="re_e2e_standin"
# Inbound email: Resend's webhook (signed with this secret, as RESEND_WEBHOOK_SECRET in
# support/env.ts), addresses at this domain, and the mail server whose DMARC results count.
export EMAIL_INBOUND_DOMAIN="inbound.e2e.example"
export RESEND_WEBHOOK_SECRET="whsec_ZTJlLXJlc2VuZC13ZWJob29rLXNlY3JldA=="
export EMAIL_TRUSTED_AUTHSERV_IDS="mx.e2e.example"
# Payments through Razorpay, answered by the stand-in (payment links send the person
# straight back); its webhooks are signed with this secret (RAZORPAY_WEBHOOK_SECRET in
# support/env.ts).
export BILLING_PROVIDER="razorpay"
export RAZORPAY_KEY_ID="rzp_test_e2e"
export RAZORPAY_KEY_SECRET="rzp-e2e-standin-secret"
export RAZORPAY_WEBHOOK_SECRET="rzp-e2e-webhook-secret"
# The platform team's address for every workspace's low-credit alerts (a stand-in inbox).
export ALERT_EMAILS="platform-alerts@e2e.example"
# Google and Microsoft sign-in, answered by the stand-in provider (app/e2e/idp.py).
export AUTH_GOOGLE_CLIENT_ID="e2e-google-client"
export AUTH_GOOGLE_CLIENT_SECRET="e2e-google-secret"
export AUTH_MICROSOFT_CLIENT_ID="e2e-microsoft-client"
export AUTH_MICROSOFT_CLIENT_SECRET="e2e-microsoft-secret"
export AUTH_MICROSOFT_TENANT="organizations"
export REST_TOOL_ALLOWED_HOSTS="api.e2e.example,site.e2e.example"
# Python tools run through the sandbox manager that e2e/scripts/sandbox.sh starts.
export SANDBOX_MANAGER_URL="http://localhost:${E2E_SANDBOX_PORT:-7830}"
export SANDBOX_CALLBACK_BASE_URL="http://localhost:$api_port"
export SANDBOX_INTERNAL_TOKEN="e2e-sandbox-internal-token"
export LC_ALL="${LC_ALL:-en_US.UTF-8}"

rm -f "$E2E_COVERAGE_FILE"
cd "$repo/apps/backend/src"
# MCP tools need the mcp release the backend pins (uv.lock); 2.x changed its client.
if ! "$python" -c 'import importlib.metadata as m, sys; sys.exit(int(m.version("mcp").split(".")[0]) >= 2)'; then
  echo "backend.sh: $python has mcp $("$python" -c 'import importlib.metadata as m; print(m.version("mcp"))'), but Atlas needs mcp<2 (uv.lock pins 1.28.1)." >&2
  echo "backend.sh: install the backend's locked dependencies, or put mcp 1.x first on PYTHONPATH." >&2
  exit 1
fi
"$python" -m app.e2e.database
"$python" -c 'import asyncio; from app.core.settings import get_settings; from app.db.roles import ensure_app_db_role; asyncio.run(ensure_app_db_role(get_settings()))'
"$python" -m app.e2e.database agno-schema
(cd .. && "$python" -m alembic upgrade head >"$run_dir/migrate.log" 2>&1) || { cat "$run_dir/migrate.log"; exit 1; }
"$python" -c 'import asyncio; from app.core.settings import get_settings; from app.db.roles import ensure_app_db_role; asyncio.run(ensure_app_db_role(get_settings()))'
"$python" -m app.e2e.seed
# --loop asyncio: the network guard patches Python sockets, which uvloop bypasses.
exec "$python" -m uvicorn app.main:app --host 127.0.0.1 --port "$api_port" --loop asyncio
