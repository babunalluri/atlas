#!/usr/bin/env bash
# Start the sandbox manager for the end-to-end suite (services/sandbox-manager),
# with fake-docker.sh in place of the docker CLI: Python tools run without Docker.
#   ATLAS_PYTHON        Python with fastapi, uvicorn and httpx (default python3)
#   E2E_SANDBOX_PORT    port to serve on (default 7830)
#   E2E_API_PORT        the Atlas API the sandbox calls back (default 7810)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
python="${ATLAS_PYTHON:-python3}"
port="${E2E_SANDBOX_PORT:-7830}"
api_port="${E2E_API_PORT:-7810}"

export ENVIRONMENT=development
export DOCKER_BIN="$here/fake-docker.sh"
export E2E_SANDBOX_DIR="$repo/services/sandbox-python"
export E2E_SANDBOX_PYTHON="$python"
export SANDBOX_INTERNAL_TOKEN="e2e-sandbox-internal-token"
export SANDBOX_ALLOWED_PROXY_PREFIXES="http://localhost:$api_port/"
export SANDBOX_MAX_CONCURRENT=8
export REDIS_URL=""

cd "$repo/services/sandbox-manager"
exec "$python" -m uvicorn app:app --host 127.0.0.1 --port "$port"
