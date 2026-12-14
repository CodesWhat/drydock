#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)
COMPOSE_FILE="$REPO_ROOT/test/qa-compose.yml"
COMPOSE_WATCHER_FILE="$REPO_ROOT/test/qa-compose.file-watcher.yml"
PROJECT_NAME="${DD_PLAYWRIGHT_PROJECT:-drydock-playwright-local}"
QA_IMAGE="drydock:dev"
USER_PROVIDED_PLAYWRIGHT_PORT="${DD_PLAYWRIGHT_PORT:-}"
DD_PLAYWRIGHT_PORT="${DD_PLAYWRIGHT_PORT:-3333}"
RESTART_COLIMA="${DD_PLAYWRIGHT_RESTART_COLIMA:-true}"

is_port_available() {
	local port="$1"
	python3 - "$port" <<'PY'
import socket
import sys

port = int(sys.argv[1])
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
try:
    sock.bind(("127.0.0.1", port))
except OSError:
    raise SystemExit(1)
finally:
    sock.close()
PY
}

restart_colima() {
	if [[ $RESTART_COLIMA != "true" ]]; then
		return
	fi

	if ! command -v colima >/dev/null 2>&1; then
		return
	fi

	echo "Restarting Colima..."
	colima stop >/dev/null 2>&1 || true
	colima start >/dev/null
}

wait_for_docker_engine() {
	for _ in $(seq 1 60); do
		if docker info >/dev/null 2>&1; then
			return
		fi
		sleep 1
	done

	echo "Docker engine did not become ready."
	exit 1
}

remove_stale_playwright_containers() {
	local stale
	stale=$(
		{
			docker ps -a --filter "name=drydock-playwright-" --format '{{.Names}}' || true
			docker ps -a --filter "label=com.docker.compose.project.config_files=$COMPOSE_FILE,$COMPOSE_WATCHER_FILE" --format '{{.Names}}' || true
		} | awk 'NF' | sort -u
	)
	if [[ -z $stale ]]; then
		return
	fi

	echo "Removing stale Playwright containers..."
	while IFS= read -r name; do
		[[ -z $name ]] && continue
		docker rm -f "$name" >/dev/null 2>&1 || true
	done <<<"$stale"
}

# Fresh random Basic-auth passwords for every launch. Compose refuses to start
# without the hashes, and the Playwright suite reads the matching passwords.
eval "$(node "$SCRIPT_DIR/qa-credentials.mjs")"
export DD_QA_ADMIN_HASH DD_QA_ADMIN_PASSWORD DD_QA_TOTP_HASH DD_QA_TOTP_PASSWORD \
	DD_QA_VIEWER_HASH DD_QA_VIEWER_PASSWORD DD_QA_OPERATOR_HASH DD_QA_OPERATOR_PASSWORD

restart_colima
wait_for_docker_engine
remove_stale_playwright_containers

if ! is_port_available "$DD_PLAYWRIGHT_PORT"; then
	echo "DD_PLAYWRIGHT_PORT=$DD_PLAYWRIGHT_PORT is already in use."
	if command -v lsof >/dev/null 2>&1; then
		echo "   Holders (lsof -nP -iTCP:${DD_PLAYWRIGHT_PORT}):"
		lsof -nP -iTCP:"$DD_PLAYWRIGHT_PORT" 2>/dev/null | sed 's/^/     /' || true
	fi
	if [[ -z $USER_PROVIDED_PLAYWRIGHT_PORT ]]; then
		echo "   Default QA runs use localhost:3333. Kill the listener above or set DD_PLAYWRIGHT_PORT to a free port."
	fi
	exit 1
fi

export DD_PLAYWRIGHT_PORT

PLAYWRIGHT_BASE_URL="${DD_PLAYWRIGHT_BASE_URL:-http://localhost:${DD_PLAYWRIGHT_PORT}}"
HEALTH_URL="${DD_PLAYWRIGHT_HEALTH_URL:-${PLAYWRIGHT_BASE_URL}/health}"

FILE_WATCHER_DIR=""

cleanup() {
	docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" -f "$COMPOSE_WATCHER_FILE" down -v --remove-orphans >/dev/null 2>&1 || true
	if [[ -n $FILE_WATCHER_DIR ]]; then
		rm -rf "$FILE_WATCHER_DIR"
	fi
}
trap cleanup EXIT

# The file watcher override mounts this directory. A fresh copy of the fixture per
# run keeps the watcher-images spec starting from the same list every time.
FILE_WATCHER_DIR=$(mktemp -d)
cp "$REPO_ROOT/test/fixtures/file-watcher-images.yml" "$FILE_WATCHER_DIR/images.yml"
export DD_PLAYWRIGHT_FILE_WATCHER_DIR="$FILE_WATCHER_DIR"

iso8601_to_epoch() {
	local timestamp="$1"
	python3 - "$timestamp" <<'PY'
import datetime
import sys

ts = sys.argv[1].strip()
if not ts:
    raise SystemExit(1)

if ts.endswith("Z"):
    ts = f"{ts[:-1]}+00:00"

try:
    dt = datetime.datetime.fromisoformat(ts)
except ValueError:
    raise SystemExit(1)

if dt.tzinfo is None:
    dt = dt.replace(tzinfo=datetime.timezone.utc)

print(int(dt.timestamp()))
PY
}

should_build_qa_image() {
	if ! docker image inspect "$QA_IMAGE" >/dev/null 2>&1; then
		echo "QA image '$QA_IMAGE' not found; building..."
		return 0
	fi

	local image_created
	image_created=$(docker image inspect --format='{{.Created}}' "$QA_IMAGE" 2>/dev/null | head -n 1 || true)
	if [[ -z $image_created ]]; then
		echo "Unable to read '$QA_IMAGE' creation timestamp; building..."
		return 0
	fi

	local last_commit_epoch
	last_commit_epoch=$(git -C "$REPO_ROOT" log -1 --format=%ct 2>/dev/null || true)
	if [[ ! $last_commit_epoch =~ ^[0-9]+$ ]]; then
		echo "Unable to read latest git commit timestamp; building..."
		return 0
	fi

	if ! command -v python3 >/dev/null 2>&1; then
		echo "python3 is unavailable for timestamp parsing; building..."
		return 0
	fi

	local image_created_epoch
	if ! image_created_epoch=$(iso8601_to_epoch "$image_created"); then
		echo "Unable to parse '$QA_IMAGE' creation timestamp; building..."
		return 0
	fi

	if ((image_created_epoch >= last_commit_epoch)); then
		echo "Reusing '$QA_IMAGE' (newer than latest commit)."
		return 1
	fi

	echo "Latest commit is newer than '$QA_IMAGE'; rebuilding..."
	return 0
}

echo "Ensuring no stale Playwright QA stack is running..."
docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" -f "$COMPOSE_WATCHER_FILE" down -v --remove-orphans >/dev/null 2>&1 || true

if should_build_qa_image; then
	echo "Building drydock QA image ($QA_IMAGE)..."
	docker build --build-arg DD_VERSION=prepush --tag "$QA_IMAGE" "$REPO_ROOT"
fi

echo "Starting Playwright QA stack..."
docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" -f "$COMPOSE_WATCHER_FILE" up -d

echo "Waiting for Playwright QA health: $HEALTH_URL"
for _ in $(seq 1 60); do
	if curl -sf "$HEALTH_URL" >/dev/null 2>&1; then
		echo "Playwright QA is healthy"
		break
	fi
	sleep 2
done

if ! curl -sf "$HEALTH_URL" >/dev/null 2>&1; then
	echo "Playwright QA failed to become healthy after 120 seconds."
	docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" -f "$COMPOSE_WATCHER_FILE" ps || true
	docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" -f "$COMPOSE_WATCHER_FILE" logs --no-color --tail 80 || true
	exit 1
fi

echo "Running Playwright E2E tests..."
(cd "$REPO_ROOT/e2e" && DD_PLAYWRIGHT_BASE_URL="$PLAYWRIGHT_BASE_URL" npm run test:playwright)

echo "Playwright E2E tests completed"
