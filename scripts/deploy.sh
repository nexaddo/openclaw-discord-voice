#!/bin/bash
set -euo pipefail

# Build and smoke-test a local image for the selected environment.
# Usage: ./scripts/deploy.sh [dev|staging|production]

ENVIRONMENT="${1:-staging}"
IMAGE_REPOSITORY="${IMAGE_REPOSITORY:-ghcr.io/nexaddo/openclaw-discord-voice}"
DEPLOY_PORT="${DEPLOY_PORT:-3000}"
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "$SCRIPT_DIR/.."

case "$ENVIRONMENT" in
  dev|staging|production) ;;
  *) echo "Unknown environment: $ENVIRONMENT" >&2; exit 1 ;;
esac

if ! [[ "$DEPLOY_PORT" =~ ^[1-9][0-9]{3,4}$ ]] || (( DEPLOY_PORT < 1024 || DEPLOY_PORT > 65535 )); then
  echo "DEPLOY_PORT must be between 1024 and 65535" >&2
  exit 1
fi

IMAGE_TAG="$IMAGE_REPOSITORY:$(git rev-parse --short HEAD)"
LATEST_TAG="$IMAGE_REPOSITORY:latest-$ENVIRONMENT"
BASE_URL="http://127.0.0.1:$DEPLOY_PORT"

npm run lint
npm run format:check
npm run build
npm run test:coverage

docker build -t "$IMAGE_TAG" .
image_bytes=$(docker image inspect --format '{{.Size}}' "$IMAGE_TAG")
echo "Image size: $image_bytes bytes"
if (( image_bytes > 200 * 1024 * 1024 )); then
  echo "Warning: image exceeds the 200 MiB target" >&2
fi

container=$(docker run --detach --publish "127.0.0.1:$DEPLOY_PORT:3000" "$IMAGE_TAG")
trap 'docker rm -f "$container" >/dev/null' EXIT
"$SCRIPT_DIR/health-check.sh" "$BASE_URL/health?detail=0"
"$SCRIPT_DIR/smoke-test.sh" dev "$BASE_URL"

docker tag "$IMAGE_TAG" "$LATEST_TAG"
echo "Smoke-tested $IMAGE_TAG for $ENVIRONMENT"
