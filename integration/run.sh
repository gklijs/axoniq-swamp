#!/usr/bin/env bash
# Runs the docker-backed integration tests against a throwaway Axon Server.
#
#   ./integration/run.sh
#
# Override the host ports with AXON_HTTP_PORT / AXON_GRPC_PORT. Point at an
# already running server instead with AXON_BASE_URL (compose is still started
# in that case unless you pass --no-compose).
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v deno >/dev/null 2>&1; then
  echo "deno is required: https://deno.land/#installation" >&2
  exit 1
fi

started_compose=0
cleanup() {
  if [[ "$started_compose" == "1" ]]; then
    docker compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [[ "${1:-}" != "--no-compose" ]]; then
  started_compose=1
  docker compose up --build --detach --wait
fi

export AXON_BASE_URL="${AXON_BASE_URL:-http://localhost:${AXON_HTTP_PORT:-18024}}"
echo "Running integration tests against $AXON_BASE_URL"
deno test --allow-all axon_server_integration_test.ts
