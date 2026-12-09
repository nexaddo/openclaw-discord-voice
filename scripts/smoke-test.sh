#!/bin/bash
set -euo pipefail

# Usage: ./scripts/smoke-test.sh [dev|staging|production] [base-url]
ENVIRONMENT="${1:-dev}"
BASE_URL="${2:-${BASE_URL:-}}"

case "$ENVIRONMENT" in
  dev) BASE_URL="${BASE_URL:-http://127.0.0.1:3000}" ;;
  staging|production)
    if [[ -z "$BASE_URL" ]]; then
      echo "A base URL is required for $ENVIRONMENT" >&2
      exit 1
    fi
    ;;
  *) echo "Unknown environment: $ENVIRONMENT" >&2; exit 1 ;;
esac

BASE_URL="${BASE_URL%/}"
tmp_dir=$(mktemp -d)
trap 'rm -rf -- "$tmp_dir"' EXIT

check() {
  local endpoint="$1" expected="$2" body_pattern="$3" status
  status=$(curl --silent --show-error --max-time 5 --output "$tmp_dir/body" --write-out '%{http_code}' "$BASE_URL$endpoint")
  if [[ ! "$status" =~ ^($expected)$ ]] || ! grep -Eq "$body_pattern" "$tmp_dir/body"; then
    echo "$endpoint failed smoke validation (HTTP $status, expected $expected)" >&2
    exit 1
  fi
  echo "$endpoint passed (HTTP $status)"
}

check '/health' '200' '"status":"(healthy|degraded)"'
check '/health?detail=0' '200' '^OK$'
check '/live' '200' '"alive":true'
check '/metrics' '200' '^# TYPE pipeline_request_duration_seconds histogram$'
if [[ "$ENVIRONMENT" == dev ]]; then
  check '/ready' '200|503' '"ready":(true|false)'
else
  check '/ready' '200' '"ready":true'
fi
check '/nonexistent-smoke-test' '404' '"error":"Not found"'
