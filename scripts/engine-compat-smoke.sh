#!/usr/bin/env bash
# Docker Engine compatibility smoke. For each requested engine version it starts
# a nested docker:<version>-dind engine, runs a pinned old nginx target and the
# drydock image against it, and checks the two paths users depend on: the watch
# path (drydock lists the target, sees a newer tag) and the update path (an API
# update request leaves the target on a newer tag). It also fails a version when
# drydock's log shows a Docker API version rejection.
#
# Usage:
#   scripts/engine-compat-smoke.sh --image <drydock image ref> [--direct] [versions...]
#   bash ~/scripts/nas-docker.sh --exec bash scripts/engine-compat-smoke.sh \
#     --image <drydock image ref> 24 25 26 27 28 29
#
# The image ref is required and nothing in this file names a drydock version.
# Versions default to: 24 25 26 27 28 29. Only the docker CLI of the current
# environment is used, so run it through the NAS testbed helper, never against a
# production engine.
#
# --direct skips the nested engines and runs the same checks against the engine
# the docker CLI already talks to (the testbed's own). Watch-by-default stays off
# and the update is requested only for the smoke target.
#
# Result handling: a failure never stops the matrix. A nested engine that never
# starts, or an image that can't be pulled into it, is UNVERIFIED (the testbed
# is the problem). Drydock misbehaving against a running engine is FAIL. The exit
# code is 1 when any version is FAIL, 3 when no version could be verified at all,
# otherwise 0.
#
# Every container and volume the run creates carries the label
# dev.codeswhat.drydock.engine-smoke=<run id>. Cleanup removes only that label.
#
# Tunables (seconds): ENGINE_SMOKE_DAEMON_TIMEOUT (120), ENGINE_SMOKE_CHECK_TIMEOUT
# (180), ENGINE_SMOKE_POLL_INTERVAL (2).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_VERSIONS="24 25 26 27 28 29"
LABEL_KEY="dev.codeswhat.drydock.engine-smoke"
TARGET_NAME="smoke-target"
TARGET_IMAGE="nginx:1.26.0-alpine"
TARGET_INCLUDE='^1\.26\.\d+-alpine$'
TARGET_NEWER='(^|/)nginx:1\.26\.[1-9][0-9]*-alpine(@sha256:[0-9a-f]+)?$'
DIRECT_PROBE_IMAGE=busybox:stable
DD_NAME="smoke-drydock"
DD_PORT=3000
NESTED_PORT=13000
SMOKE_USER="smoke"
DAEMON_TIMEOUT="${ENGINE_SMOKE_DAEMON_TIMEOUT:-120}"
CHECK_TIMEOUT="${ENGINE_SMOKE_CHECK_TIMEOUT:-180}"
POLL_INTERVAL="${ENGINE_SMOKE_POLL_INTERVAL:-2}"

image=""
direct=0
versions=()

usage() {
	echo "Usage: $0 --image <drydock image ref> [--direct] [versions...]" >&2
	echo "Default versions: ${DEFAULT_VERSIONS}" >&2
}

while [ $# -gt 0 ]; do
	case "$1" in
	--image)
		if [ $# -lt 2 ] || [ -z "${2:-}" ]; then
			echo "--image needs a value" >&2
			usage
			exit 2
		fi
		image="$2"
		shift 2
		;;
	--image=*)
		image="${1#--image=}"
		shift
		;;
	--direct)
		direct=1
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	-*)
		echo "Unknown option: $1" >&2
		usage
		exit 2
		;;
	*)
		case "$1" in
		*[!0-9.]* | "" | .* | *.)
			echo "Not a Docker Engine version: $1" >&2
			exit 2
			;;
		esac
		versions+=("$1")
		shift
		;;
	esac
done

if [ -z "${image}" ]; then
	echo "--image <drydock image ref> is required (no default image is baked in)." >&2
	usage
	exit 2
fi

if [ "${#versions[@]}" -eq 0 ]; then
	# shellcheck disable=SC2206 # splitting the default list on spaces is intended
	versions=(${DEFAULT_VERSIONS})
fi
if [ "${direct}" -eq 1 ]; then
	versions=("direct")
fi

RUN_ID="$(date +%s)-$$"
LABEL="${LABEL_KEY}=${RUN_ID}"
NAME_PREFIX="dd-engine-smoke-${RUN_ID}"
if [ "${direct}" -eq 1 ]; then
	NAME_PREFIX="dd-engine-direct-${RUN_ID}"
	# The testbed's own engine also runs other work, so nothing may collide with it.
	TARGET_NAME="${NAME_PREFIX}-target"
	DD_NAME="${NAME_PREFIX}-drydock"
fi

pulled_images=()
rows=()
machine_lines=()
any_fail=0
any_unverified=0
any_ok=0

log() {
	printf '[engine-smoke] %s\n' "$*" >&2
}

# Removes everything this run created, found by label. Safe to run repeatedly.
cleanup_labelled() {
	local ids
	ids="$(docker ps -aq --filter "label=${LABEL}" 2>/dev/null || true)"
	if [ -n "${ids}" ]; then
		# shellcheck disable=SC2086 # one id per word
		docker rm -f -v ${ids} >/dev/null 2>&1 || true
	fi
	ids="$(docker volume ls -q --filter "label=${LABEL}" 2>/dev/null || true)"
	if [ -n "${ids}" ]; then
		# shellcheck disable=SC2086
		docker volume rm -f ${ids} >/dev/null 2>&1 || true
	fi
	local img
	for img in ${pulled_images[@]+"${pulled_images[@]}"}; do
		docker rmi "${img}" >/dev/null 2>&1 || true
	done
	pulled_images=()
}

# shellcheck disable=SC2317,SC2329 # invoked via trap or poll
on_exit() {
	local status=$?
	trap - EXIT
	cleanup_labelled
	exit "${status}"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

# eng <docker args...>: run docker against the engine under test.
eng() {
	if [ "${direct}" -eq 1 ]; then
		docker "$@"
	else
		docker exec "${dind_name}" docker "$@"
	fi
}

# poll <seconds> <command...>: retry until the command succeeds or time runs out.
poll() {
	local limit="$1"
	shift
	local waited=0
	while :; do
		if "$@"; then
			return 0
		fi
		if [ "${waited}" -ge "${limit}" ]; then
			return 1
		fi
		sleep "${POLL_INTERVAL}"
		waited=$((waited + POLL_INTERVAL))
	done
}

# api <GET|POST> <path>: call the drydock API from next to the engine.
api() {
	local method="$1" path="$2"
	local post=""
	if [ "${method}" = "POST" ]; then
		post="--post-data="
	fi
	if [ "${direct}" -eq 1 ]; then
		docker run --rm --label "${LABEL}" --network "container:${DD_NAME}" -e "SMOKE_AUTH=${auth_b64}" \
			"${DIRECT_PROBE_IMAGE}" sh -c "wget -q -O- ${post:+${post}} --header \"Authorization: Basic \$SMOKE_AUTH\" http://127.0.0.1:${DD_PORT}${path}"
	else
		docker exec -e "SMOKE_AUTH=${auth_b64}" "${dind_name}" sh -c \
			"wget -q -O- ${post:+${post}} --header \"Authorization: Basic \$SMOKE_AUTH\" http://127.0.0.1:${NESTED_PORT}${path}"
	fi
}

daemon_ready() {
	docker exec "${dind_name}" docker version >/dev/null 2>&1
}

dind_running() {
	[ "$(docker inspect -f '{{.State.Running}}' "${dind_name}" 2>/dev/null || echo false)" = "true" ]
}

wait_for_daemon() {
	local waited=0
	while :; do
		if daemon_ready; then
			return 0
		fi
		if ! dind_running; then
			return 1
		fi
		if [ "${waited}" -ge "${DAEMON_TIMEOUT}" ]; then
			return 1
		fi
		sleep "${POLL_INTERVAL}"
		waited=$((waited + POLL_INTERVAL))
	done
}

# shellcheck disable=SC2317,SC2329 # invoked via trap or poll
is_healthy() {
	[ "$(eng inspect -f '{{.State.Health.Status}}' "${DD_NAME}" 2>/dev/null || true)" = "healthy" ]
}

# Prints "<id> <updateAvailable> <tag>" for the smoke target from the API list.
target_state() {
	local body
	body="$(api GET /api/v1/containers 2>/dev/null)" || return 1
	# shellcheck disable=SC2016 # the script is JavaScript, not shell
	printf '%s' "${body}" | node -e '
let raw = "";
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  try {
    const list = JSON.parse(raw).data || [];
    const hit = list.find((c) => c.name === process.argv[1]);
    if (!hit) process.exit(1);
    const tag = hit.result && hit.result.tag ? hit.result.tag : "";
    process.stdout.write(`${hit.id} ${hit.updateAvailable ? "true" : "false"} ${tag}\n`);
  } catch {
    process.exit(1);
  }
});' "${TARGET_NAME}"
}

# shellcheck disable=SC2317,SC2329 # invoked via trap or poll
target_listed() {
	target_state >/dev/null 2>&1
}

# shellcheck disable=SC2317,SC2329 # invoked via trap or poll
target_has_update() {
	local state
	state="$(target_state 2>/dev/null)" || return 1
	case "${state}" in
	*" true "*) return 0 ;;
	*) return 1 ;;
	esac
}

# shellcheck disable=SC2317,SC2329 # invoked via trap or poll
target_running_newer() {
	local state
	state="$(eng inspect -f '{{.State.Running}} {{.Config.Image}}' "${TARGET_NAME}" 2>/dev/null)" || return 1
	case "${state}" in
	true\ *) printf '%s' "${state#true }" | grep -Eq "${TARGET_NEWER}" ;;
	*) return 1 ;;
	esac
}

# Runs one version end to end. Sets r_server r_api r_min r_watch r_update r_note r_digest.
run_version() {
	local ver="$1"
	r_server="-"
	r_api="-"
	r_min="-"
	r_watch="UNVERIFIED"
	r_update="UNVERIFIED"
	r_note=""
	r_digest="-"
	dind_name="${NAME_PREFIX}-${ver}"
	local volume="${dind_name}-lib"

	if [ "${direct}" -eq 0 ]; then
		local dind_image="docker:${ver}-dind"
		local major="${ver%%.*}"
		if ! docker image inspect "${dind_image}" >/dev/null 2>&1; then
			pulled_images+=("${dind_image}")
		fi
		docker volume create --label "${LABEL}" "${volume}" >/dev/null 2>&1 || true
		local run_args=(run -d --privileged --name "${dind_name}" --label "${LABEL}"
			-v "${volume}:/var/lib/docker" -e DOCKER_TLS_CERTDIR=)
		if [ "${major}" -ge 28 ]; then
			run_args+=(-e DOCKER_INSECURE_NO_IPTABLES_RAW=1)
		fi
		run_args+=("${dind_image}" --storage-driver=vfs)
		if [ "${major}" -ge 29 ]; then
			run_args+=(--feature containerd-snapshotter=false)
		fi
		local start_out
		if ! start_out="$(docker "${run_args[@]}" 2>&1)"; then
			r_note="nested engine did not start: $(printf '%s' "${start_out}" | tail -n 1)"
			return 0
		fi
		if ! wait_for_daemon; then
			r_note="nested engine never became ready: $(docker logs --tail 3 "${dind_name}" 2>&1 | tr '\n' ' ' | cut -c1-200)"
			return 0
		fi
	fi

	local versions_line
	versions_line="$(eng version --format '{{.Server.Version}} {{.Server.APIVersion}} {{.Server.MinAPIVersion}}' 2>/dev/null || true)"
	if [ -n "${versions_line}" ]; then
		read -r r_server r_api r_min <<<"${versions_line}"
		r_api="${r_api:-?}"
		r_min="${r_min:-?}"
	fi

	local pull_out
	if [ "${direct}" -eq 1 ] && ! pull_out="$(eng pull "${DIRECT_PROBE_IMAGE}" 2>&1)"; then
		r_note="could not pull ${DIRECT_PROBE_IMAGE}: $(printf '%s' "${pull_out}" | tail -n 1 | cut -c1-160)"
		return 0
	fi
	if ! pull_out="$(eng pull "${TARGET_IMAGE}" 2>&1)"; then
		r_note="could not pull ${TARGET_IMAGE}: $(printf '%s' "${pull_out}" | tail -n 1 | cut -c1-160)"
		return 0
	fi
	if ! pull_out="$(eng pull "${image}" 2>&1)"; then
		r_note="could not pull drydock image: $(printf '%s' "${pull_out}" | tail -n 1 | cut -c1-160)"
		return 0
	fi
	r_digest="$(eng image inspect -f '{{index .RepoDigests 0}}' "${image}" 2>/dev/null || echo "-")"

	local labels=(--label "${LABEL}")
	if [ "${direct}" -eq 0 ]; then
		labels=()
	fi
	if ! eng run -d --name "${TARGET_NAME}" ${labels[@]+"${labels[@]}"} \
		--label dd.watch=true --label "dd.tag.include=${TARGET_INCLUDE}" "${TARGET_IMAGE}" >/dev/null 2>&1; then
		r_note="could not start the target container"
		return 0
	fi

	local publish=()
	if [ "${direct}" -eq 0 ]; then
		publish=(-p "127.0.0.1:${NESTED_PORT}:${DD_PORT}")
	fi
	if ! eng run -d --name "${DD_NAME}" ${labels[@]+"${labels[@]}"} ${publish[@]+"${publish[@]}"} \
		-v /var/run/docker.sock:/var/run/docker.sock \
		-e DD_WATCHER_LOCAL_WATCHBYDEFAULT=false \
		-e DD_ACTION_DOCKER_SMOKE_AUTO=false \
		-e "DD_AUTH_BASIC_SMOKE_USER=${SMOKE_USER}" \
		-e "DD_AUTH_BASIC_SMOKE_HASH=${smoke_hash}" \
		"${image}" >/dev/null 2>&1; then
		r_watch="FAIL"
		r_update="FAIL"
		r_note="drydock container did not start"
		return 0
	fi

	if ! poll "${CHECK_TIMEOUT}" is_healthy; then
		r_watch="FAIL"
		r_update="FAIL"
		r_note="drydock never reported healthy"
		eng logs --tail 20 "${DD_NAME}" >&2 2>&1 || true
		return 0
	fi

	local api_error=""
	api_error="$(eng logs "${DD_NAME}" 2>&1 | grep -Ei 'client version [0-9.]+ is too old|API version .* (is )?too (old|new)' | head -n 1 || true)"

	if [ -n "${api_error}" ]; then
		r_watch="FAIL"
		r_update="FAIL"
		r_note="docker API version error: $(printf '%s' "${api_error}" | cut -c1-160)"
		return 0
	fi

	if poll "${CHECK_TIMEOUT}" target_listed; then
		r_watch="PASS"
	else
		r_watch="FAIL"
		r_update="FAIL"
		r_note="target never appeared in the container list"
		eng logs --tail 20 "${DD_NAME}" >&2 2>&1 || true
		return 0
	fi

	if ! poll "${CHECK_TIMEOUT}" target_has_update; then
		r_watch="FAIL"
		r_update="FAIL"
		r_note="target listed but no update was detected"
		eng logs --tail 20 "${DD_NAME}" >&2 2>&1 || true
		return 0
	fi

	local state target_id
	state="$(target_state 2>/dev/null || true)"
	target_id="${state%% *}"
	local update_out
	if ! update_out="$(api POST "/api/v1/containers/${target_id}/update" 2>&1)"; then
		r_update="FAIL"
		r_note="update request rejected: $(printf '%s' "${update_out}" | tail -n 1 | cut -c1-160)"
		return 0
	fi
	if poll "${CHECK_TIMEOUT}" target_running_newer; then
		r_update="PASS"
	else
		r_update="FAIL"
		r_note="target did not move to a newer tag"
		eng logs --tail 20 "${DD_NAME}" >&2 2>&1 || true
		return 0
	fi

	api_error="$(eng logs "${DD_NAME}" 2>&1 | grep -Ei 'client version [0-9.]+ is too old|API version .* (is )?too (old|new)' | head -n 1 || true)"
	if [ -n "${api_error}" ]; then
		r_watch="FAIL"
		r_note="docker API version error: $(printf '%s' "${api_error}" | cut -c1-160)"
	fi
	return 0
}

# Setup problems (testbed) are UNVERIFIED, product problems are FAIL.
record_result() {
	local ver="$1"
	local status="ok"
	if [ "${r_watch}" = "FAIL" ] || [ "${r_update}" = "FAIL" ]; then
		status="fail"
		any_fail=1
	elif [ "${r_watch}" = "UNVERIFIED" ] || [ "${r_update}" = "UNVERIFIED" ]; then
		status="unverified"
		any_unverified=1
	fi
	if [ "${status}" = "ok" ]; then
		any_ok=1
	fi
	local cell_note="${r_note//|//}"
	rows+=("| ${ver} | ${r_server} | ${r_api} | ${r_min} | ${r_watch} | ${r_update} | ${cell_note:--} |")
	machine_lines+=("RESULT version=${ver} server=${r_server} api=${r_api} min_api=${r_min} watch=${r_watch} update=${r_update} status=${status} digest=${r_digest} note=\"${r_note//\"/\'}\"")
}

# One fresh Basic account per run. The hash comes from the QA credential routine.
if ! credentials="$(node "${SCRIPT_DIR}/qa-credentials.mjs" --format=dotenv)"; then
	echo "Could not run scripts/qa-credentials.mjs" >&2
	exit 2
fi
smoke_password="$(printf '%s\n' "${credentials}" | sed -n 's/^DD_QA_ADMIN_PASSWORD=//p')"
smoke_hash="$(printf '%s\n' "${credentials}" | sed -n 's/^DD_QA_ADMIN_HASH=//p')"
if [ -z "${smoke_password}" ] || [ -z "${smoke_hash}" ]; then
	echo "Could not generate smoke credentials with scripts/qa-credentials.mjs" >&2
	exit 2
fi
auth_b64="$(printf '%s:%s' "${SMOKE_USER}" "${smoke_password}" | base64 | tr -d '\n')"

log "run ${RUN_ID}, image ${image}, versions: ${versions[*]}"
for ver in "${versions[@]}"; do
	log "engine ${ver}"
	run_version "${ver}" || true
	record_result "${ver}"
	# Tear this version down before starting the next one.
	cleanup_labelled
done

echo
echo "| Requested | Server | API | Min API | Watch | Update | Note |"
echo "| --- | --- | --- | --- | --- | --- | --- |"
for row in "${rows[@]}"; do
	echo "${row}"
done
echo
for line in "${machine_lines[@]}"; do
	echo "${line}"
done

if [ "${any_fail}" -eq 1 ]; then
	log "FAIL: drydock failed against at least one running engine"
	exit 1
fi
if [ "${any_unverified}" -eq 1 ]; then
	log "warning: at least one version is UNVERIFIED (testbed problem, not a drydock failure)"
fi
if [ "${any_ok}" -eq 0 ]; then
	log "no version was verified"
	exit 3
fi
exit 0
