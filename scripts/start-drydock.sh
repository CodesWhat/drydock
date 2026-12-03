#!/bin/bash

set -e

export DOCKER_BUILDKIT=1

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DRYDOCK_IMAGE=${DD_E2E_IMAGE:-drydock}

echo "Starting drydock container for local e2e tests..."

# Ensure no stale drydock container exists (cleanup may have missed it)
docker rm -f drydock 2>/dev/null || true

# Pick a random available port (avoids conflicts with QA or other services)
DD_E2E_PORT=${DD_PORT:-0}
if [ "$DD_E2E_PORT" -eq 0 ]; then
	DD_E2E_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("",0)); print(s.getsockname()[1]); s.close()')
fi
export DD_PORT="$DD_E2E_PORT"

# Persist port for GitHub Actions (each step runs in a new shell)
if [ -n "${GITHUB_ENV:-}" ]; then
	echo "DD_PORT=$DD_E2E_PORT" >>"$GITHUB_ENV"
fi

build_drydock_image() {
	local attempt max_attempts
	max_attempts=2

	for attempt in $(seq 1 "$max_attempts"); do
		if docker build -t "$DRYDOCK_IMAGE" --build-arg DD_VERSION=local "$SCRIPT_DIR/.."; then
			return 0
		fi

		if [ "$attempt" -lt "$max_attempts" ]; then
			echo "Docker build failed, pruning builder cache and retrying once..."
			docker builder prune -af >/dev/null 2>&1 || true
			sleep 1
		fi
	done

	return 1
}

# CI consumes the exact image produced by the build job. Local runs keep the
# convenient source-build default.
if [ "${DD_E2E_SKIP_BUILD:-false}" = "true" ]; then
	if ! docker image inspect "$DRYDOCK_IMAGE" >/dev/null 2>&1; then
		echo "prebuilt drydock image not found: $DRYDOCK_IMAGE"
		exit 1
	fi
else
	build_drydock_image
fi

# Build docker run args. Registries without real credentials are registered
# with an empty-string config (anonymous mode) to avoid failed-auth-then-retry
# delays that make the E2E startup time unpredictable.
DOCKER_ARGS=(
	run -d
	--name drydock
	--publish "127.0.0.1:${DD_E2E_PORT}:3000"
	--volume /var/run/docker.sock:/var/run/docker.sock
	# Config file fixture (roadmap 7.1): the same one test/qa-compose.yml mounts,
	# so api-config.feature sees a present file with DD_SERVER_NAME sourced from it.
	--volume "${SCRIPT_DIR}/../test/qa-drydock.yml:/config/drydock.yml:ro"
	--env DD_ACTION_DOCKER_LOCAL_AUTO=false
	--env DD_NOTIFICATION_MOCK_EXAMPLE_MOCK=mock
	--env DD_WATCHER_LOCAL_WATCHBYDEFAULT=false
	--env DD_WATCHER_LOCAL_JITTER=0
	--env DD_LOG_LEVEL=debug
)

# ECR — dummy credentials are fine (no retry logic, fast 401)
DOCKER_ARGS+=(--env DD_REGISTRY_ECR_PRIVATE_ACCESSKEYID="${AWS_ACCESSKEY_ID:-dummy}")
DOCKER_ARGS+=(--env DD_REGISTRY_ECR_PRIVATE_SECRETACCESSKEY="${AWS_SECRET_ACCESSKEY:-dummy}")
DOCKER_ARGS+=(--env DD_REGISTRY_ECR_PRIVATE_REGION=eu-west-1)

# GHCR — use real credentials or register anonymously
if [ -n "${GITHUB_USERNAME:-}" ]; then
	DOCKER_ARGS+=(--env DD_REGISTRY_GHCR_PRIVATE_USERNAME="$GITHUB_USERNAME")
	DOCKER_ARGS+=(--env DD_REGISTRY_GHCR_PRIVATE_TOKEN="${GITHUB_TOKEN:-}")
else
	DOCKER_ARGS+=(--env "DD_REGISTRY_GHCR_PRIVATE=")
fi

# GitLab — token is required by schema. Without a token the GitLab fixture and
# tagged scenarios are skipped, but the registry is still present for API shape
# checks.
DOCKER_ARGS+=(--env DD_REGISTRY_GITLAB_PRIVATE_TOKEN="${GITLAB_TOKEN:-dummy}")

# LSCR — use real credentials or register anonymously
if [ -n "${GITHUB_USERNAME:-}" ]; then
	DOCKER_ARGS+=(--env DD_REGISTRY_LSCR_PRIVATE_USERNAME="$GITHUB_USERNAME")
	DOCKER_ARGS+=(--env DD_REGISTRY_LSCR_PRIVATE_TOKEN="${GITHUB_TOKEN:-}")
else
	DOCKER_ARGS+=(--env "DD_REGISTRY_LSCR_PRIVATE=")
fi

# ACR — dummy credentials are fine (no matching test container)
DOCKER_ARGS+=(--env DD_REGISTRY_ACR_PRIVATE_CLIENTID="${ACR_CLIENT_ID:-89dcf54b-ef99-4dc1-bebb-8e0eacafdac8}")
DOCKER_ARGS+=(--env DD_REGISTRY_ACR_PRIVATE_CLIENTSECRET="${ACR_CLIENT_SECRET:-dummy}")

# TrueForge — use real credentials or register anonymously
if [ -n "${TRUEFORGE_USERNAME:-}" ]; then
	DOCKER_ARGS+=(--env DD_REGISTRY_TRUEFORGE_PRIVATE_USERNAME="$TRUEFORGE_USERNAME")
	DOCKER_ARGS+=(--env DD_REGISTRY_TRUEFORGE_PRIVATE_TOKEN="$TRUEFORGE_TOKEN")
else
	DOCKER_ARGS+=(--env "DD_REGISTRY_TRUEFORGE_PRIVATE=")
fi

# GCR — dummy credentials are fine (no matching test container)
DOCKER_ARGS+=(--env DD_REGISTRY_GCR_PRIVATE_CLIENTEMAIL="${GCR_CLIENT_EMAIL:-gcr@drydock-test.iam.gserviceaccount.com}")
GCR_KEY_KIND='PRIVATE KEY'
GCR_DUMMY_PRIVATE_KEY="-----BEGIN ${GCR_KEY_KIND}-----\nnot-a-real-key\n-----END ${GCR_KEY_KIND}-----"
DOCKER_ARGS+=(--env "DD_REGISTRY_GCR_PRIVATE_PRIVATEKEY=${GCR_PRIVATE_KEY:-$GCR_DUMMY_PRIVATE_KEY}")

DOCKER_ARGS+=(
	--env DD_AUTH_BASIC_JOHN_USER="john"
	--env DD_AUTH_BASIC_JOHN_HASH="argon2id\$65536\$3\$4\$ZHJ5ZG9jay1iYXNpYy1hdXRoLXNhbHQ=\$GumQTfvOsp+hTyVxLIQvvP2izj/+lCCVYTPnwm9+ZC0+x0OQomJgNgIYFI7e5iUZtblM2rlIIYIwxaAeegWMKQ=="
	--env DD_SESSION_SECRET="drydock-e2e-ci-session-secret-do-not-use-in-prod-9c4a2f8b1d6e7a3f"
	"$DRYDOCK_IMAGE"
)

docker "${DOCKER_ARGS[@]}"

# Query the randomly assigned host port
E2E_PORT=$(docker port drydock 3000/tcp | head -1 | cut -d: -f2)
if [ -z "${E2E_PORT:-}" ]; then
	E2E_PORT="$DD_E2E_PORT"
fi

# Expose port for GitHub Actions (persists to subsequent steps)
if [ -n "$GITHUB_OUTPUT" ]; then
	echo "dd_port=$E2E_PORT" >>"$GITHUB_OUTPUT"
fi

echo "drydock started on http://localhost:${E2E_PORT}"

# Wait for health endpoint to be reachable (max 60s)
echo "Waiting for drydock to be ready..."
for i in $(seq 1 30); do
	if curl --silent --show-error --fail --connect-timeout 2 "http://localhost:${E2E_PORT}/health" >/dev/null 2>&1; then
		echo "drydock is healthy"
		break
	fi
	if [ "$i" -eq 30 ]; then
		echo "drydock failed to become healthy after 60s"
		docker logs drydock --tail 30
		exit 1
	fi
	sleep 2
done

# Wait until drydock has discovered every fixture in the active Cucumber
# contract with fully resolved image data (max 150s). The checked-in manifest
# is also verified against the active feature examples by start-drydock.test.mjs.
# An aggregate count can be satisfied by unrelated containers left on a
# developer host while a fixture required by the E2E suite is absent.
AUTH_HEADER="Basic $(echo -n 'john:doe' | base64)"
REQUIRED_FIXTURES_FILE=${DD_E2E_REQUIRED_FIXTURES_FILE:-"$SCRIPT_DIR/../e2e/config/cucumber-core-fixtures.txt"}
if [ ! -s "$REQUIRED_FIXTURES_FILE" ]; then
	echo "required Cucumber fixture manifest is missing or empty: $REQUIRED_FIXTURES_FILE"
	exit 1
fi
REQUIRED_FIXTURES=()
while IFS= read -r fixture || [ -n "$fixture" ]; do
	case "$fixture" in
	'' | \#*) continue ;;
	esac
	REQUIRED_FIXTURES+=("$fixture")
done <"$REQUIRED_FIXTURES_FILE"
if [ "${#REQUIRED_FIXTURES[@]}" -eq 0 ]; then
	echo "required Cucumber fixture manifest contains no required fixtures: $REQUIRED_FIXTURES_FILE"
	exit 1
fi

# setup-test-containers.sh only starts this private-registry fixture when its
# token is present, and run-e2e-tests.sh enables the matching tagged scenarios.
if [ -n "${GITLAB_TOKEN:-}" ]; then
	REQUIRED_FIXTURES+=(gitlab_test)
fi

EXPECTED_CONTAINERS=${#REQUIRED_FIXTURES[@]}
echo "Waiting for drydock to resolve all ${EXPECTED_CONTAINERS} required fixtures (max 150s)..."
for i in $(seq 1 75); do
	CONTAINERS_JSON=""
	if CONTAINERS_JSON=$(curl -sf -H "Authorization: ${AUTH_HEADER}" "http://localhost:${E2E_PORT}/api/v1/containers" 2>/dev/null); then
		:
	fi
	READINESS=""
	if [ -n "${CONTAINERS_JSON}" ]; then
		READINESS=$(jq -r '
			(.data // []) as $containers
			| $ARGS.positional[]
			| . as $required
			| ([$containers[] | select(.name == $required)] | first) as $fixture
			| if $fixture == null then
				[$required, "missing", "container not discovered"]
			else
				([
					if (($fixture.image.name // "") | length) == 0 then "image.name" else empty end,
					if (($fixture.image.registry.name // "") | length) == 0 then "image.registry.name" else empty end,
					if (($fixture.image.registry.url // "") | length) == 0 then "image.registry.url" else empty end,
					if (($fixture.image.tag.value // "") | length) == 0 then "image.tag.value" else empty end
				]) as $missing_fields
				| if ($missing_fields | length) == 0 then
					[$required, "ready", "resolved"]
				else
					[$required, "unresolved", ($missing_fields | join(", "))]
				end
			end
			| @tsv
		' --args "${REQUIRED_FIXTURES[@]}" <<<"${CONTAINERS_JSON}" 2>/dev/null || true)
	fi

	READY=0
	MISSING_FIXTURES=("${REQUIRED_FIXTURES[@]}")
	UNRESOLVED_FIXTURES=()
	if [ -n "${READINESS}" ]; then
		MISSING_FIXTURES=()
		while IFS=$'\t' read -r fixture status detail; do
			case "$status" in
			ready) READY=$((READY + 1)) ;;
			missing) MISSING_FIXTURES+=("$fixture") ;;
			unresolved) UNRESOLVED_FIXTURES+=("$fixture ($detail)") ;;
			esac
		done <<<"${READINESS}"
	fi
	if [ "$READY" -eq "$EXPECTED_CONTAINERS" ]; then
		echo "drydock resolved all ${READY} required fixtures"
		break
	fi
	if [ "$i" -eq 75 ]; then
		echo "drydock only resolved ${READY}/${EXPECTED_CONTAINERS} required fixtures after 150s"
		if [ "${#MISSING_FIXTURES[@]}" -gt 0 ]; then
			printf 'missing required fixtures: %s\n' "$(
				IFS=,
				echo "${MISSING_FIXTURES[*]}"
			)"
		fi
		if [ "${#UNRESOLVED_FIXTURES[@]}" -gt 0 ]; then
			printf 'unresolved required fixtures: %s\n' "$(
				IFS=';'
				echo "${UNRESOLVED_FIXTURES[*]}"
			)"
		fi
		if [ -n "${CONTAINERS_JSON}" ]; then
			echo "Observed container readiness:"
			jq -r '.data[]? | "- \(.name // "<unnamed>"): image.name=\(.image.name // "<missing>"), image.registry.name=\(.image.registry.name // "<missing>"), image.registry.url=\(.image.registry.url // "<missing>"), image.tag.value=\(.image.tag.value // "<missing>")"' <<<"${CONTAINERS_JSON}" 2>/dev/null || true
		fi
		docker logs drydock --tail 50
		exit 1
	fi
	sleep 2
done
echo "Ready for e2e tests!"
