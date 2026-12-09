#!/bin/bash
set -euo pipefail

# Restore the previously recorded Docker image and verify its health.
# Usage: ./scripts/rollback.sh [dev|staging|production]

ENVIRONMENT="${1:-staging}"
STATE_FILE="${ROLLBACK_IMAGE_FILE:-.rollback-image}"
IMAGE_REPOSITORY="${IMAGE_REPOSITORY:-ghcr.io/nexaddo/openclaw-discord-voice}"
CONTAINER_NAME="${CONTAINER_NAME:-discord-voice-app}"
DEPLOY_PORT="${DEPLOY_PORT:-3000}"
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ENV_FILE="${CONTAINER_ENV_FILE:-$SCRIPT_DIR/../env/$ENVIRONMENT.env}"

case "$ENVIRONMENT" in
  dev|staging|production) ;;
  *) echo "Unknown environment: $ENVIRONMENT" >&2; exit 1 ;;
esac

state_lock="$STATE_FILE.lock"
if ! mkdir -- "$state_lock"; then
  echo "Another rollback holds $state_lock" >&2
  exit 1
fi

state_tmp=''
original=''
candidate=''
original_running=false
original_renamed=false

cleanup() {
  local result=$?
  if (( result != 0 )); then
    if [[ -n "$candidate" ]]; then
      docker rm -f "$candidate" >/dev/null || echo "Could not remove the failed rollback container" >&2
    fi
    if [[ "$original_renamed" == true ]]; then
      docker rename "$original" "$CONTAINER_NAME" || echo "Could not restore the original container name" >&2
    fi
    if [[ "$original_running" == true ]]; then
      docker start "$original" >/dev/null || echo "Could not restart the original container" >&2
    fi
  fi
  if [[ -n "$state_tmp" ]]; then
    rm -f -- "$state_tmp"
  fi
  rmdir -- "$state_lock"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

previous=$(jq -er '.previous | select(type == "string")' "$STATE_FILE")
current=$(jq -er '.current | select(type == "string")' "$STATE_FILE")
for revision in "$previous" "$current"; do
  if ! [[ "$revision" =~ ^([a-f0-9]{7,12}|[a-f0-9]{40})$ ]]; then
    echo "Rollback state contains an invalid image revision" >&2
    exit 1
  fi
done

image="$IMAGE_REPOSITORY:$previous"
if ! docker image inspect "$image" >/dev/null 2>&1; then
  docker image inspect "$previous" >/dev/null
  image="$previous"
fi

state_tmp=$(mktemp "${STATE_FILE}.XXXXXX")
if original=$(docker container inspect --format '{{.Id}}' "$CONTAINER_NAME" 2>/dev/null); then
  original_running=$(docker container inspect --format '{{.State.Running}}' "$original")
  if [[ "$original_running" == true ]]; then
    docker stop "$original" >/dev/null
  fi
  docker rename "$original" "$CONTAINER_NAME-backup-${original:0:12}"
  original_renamed=true
fi

run_options=(--name "$CONTAINER_NAME" --restart unless-stopped --publish "127.0.0.1:$DEPLOY_PORT:3000")
if [[ -f "$ENV_FILE" || -n "${CONTAINER_ENV_FILE:-}" ]]; then
  run_options+=(--env-file "$ENV_FILE")
fi
candidate=$(docker create "${run_options[@]}" "$image")
docker start "$candidate" >/dev/null
"$SCRIPT_DIR/health-check.sh" "http://127.0.0.1:$DEPLOY_PORT/health?detail=0" 3 5

jq -n --arg current "$previous" --arg previous "$current" --arg timestamp "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" \
  '{current: $current, previous: $previous, timestamp: $timestamp}' > "$state_tmp"
mv -- "$state_tmp" "$STATE_FILE"

if [[ -n "$original" ]]; then
  docker rm "$original" >/dev/null || echo "Could not remove the old container" >&2
fi
echo "Rollback complete for $ENVIRONMENT using $image"
