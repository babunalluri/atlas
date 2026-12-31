#!/usr/bin/env bash
# Stands in for the docker CLI under the sandbox manager in the end-to-end suite.
#
# `docker rm -f NAME` does nothing; `docker run ... IMAGE` starts the sandbox's
# own runner (services/sandbox-python) as a local process, talking the same
# stdin/stdout protocol the container would. There is NO isolation: it runs only
# the test suite's own tool code, on a developer's machine, never in production.
set -euo pipefail

case "${1:-}" in
  rm) exit 0 ;;
  run) ;;
  *) echo "fake-docker: unsupported command ${1:-}" >&2; exit 2 ;;
esac

work="$(mktemp -d "${TMPDIR:-/tmp}/atlas-e2e-sbx.XXXXXX")"
trap 'rm -rf "$work"' EXIT
cd "$work"
SANDBOX_WORK_DIR="$work" PYTHONPATH="$E2E_SANDBOX_DIR" PYTHONDONTWRITEBYTECODE=1 \
  "$E2E_SANDBOX_PYTHON" "$E2E_SANDBOX_DIR/runner.py"
