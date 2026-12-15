#!/usr/bin/env bash
# Cross-host dependency ordering, end to end (COMM-219 S5b).
#
# Brings up test/qa-cross-host-compose.yml (one controller, two agents, and a
# parent/child pair on each of two chains) and checks, against the real stack:
#
#   1. The dependencies API and the update-chain preview show the child on
#      agent2 depending on the parent on agent1 as a cross-host edge
#      (fromAgent / toAgent / crossHost).
#   2. A dependency-chain update updates the parent first. The child's update
#      starts only after the parent's operation succeeded: the child is never
#      seen in progress while the parent is still active, and the child's new
#      container is created after the parent's operation completed.
#   3. When the parent's update fails (its health check fails on 8.24.0, so it
#      rolls back), the child ends skipped-dependency, blamed on the parent's
#      operation, and keeps running its old image.
#
# Usage:
#   scripts/qa-cross-host-e2e.sh
#
# Docker runs through the NAS testbed helper (bash ~/scripts/nas-docker.sh),
# never the local engine, and never against the NAS host daemon. Set QA_DOCKER
# to another docker command (for CI, "docker") to use a different engine.
#
# Everything the run creates lives in the compose project QA_PROJECT (default
# dd-crosshost-e2e) and is removed on exit, pass or fail. Nothing global is
# pruned.
#
# Exit codes: 0 pass, 1 a check failed, 2 usage, 3 unverified (no engine).
#
# Tunables: QA_PROJECT, QA_IMAGE (default drydock:cross-host-e2e), QA_SKIP_BUILD=1
# (use QA_IMAGE as it is), QA_KEEP_IMAGE=1 (don't remove an image this run built),
# QA_TIMEOUT (seconds per wait, default 300), QA_POLL_INTERVAL (default 3).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMPOSE_FILE="${REPO_ROOT}/test/qa-cross-host-compose.yml"

PROJECT="${QA_PROJECT:-dd-crosshost-e2e}"
IMAGE="${QA_IMAGE:-drydock:cross-host-e2e}"
TIMEOUT="${QA_TIMEOUT:-300}"
POLL_INTERVAL="${QA_POLL_INTERVAL:-3}"
PROBE="${PROJECT}-probe"
WORKLOAD_IMAGE="quay.io/curl/curl"
PROBE_IMAGE="${WORKLOAD_IMAGE}:8.23.0"
API="http://controller:3000"
OLD_TAG="8.23.0"
NEW_TAG="8.24.0"

if [ "$#" -gt 0 ]; then
	echo "Usage: $0 (configure with QA_* environment variables, see the header)" >&2
	exit 2
fi

# shellcheck disable=SC2206 # QA_DOCKER is a command line, split on spaces on purpose
if [ -n "${QA_DOCKER:-}" ]; then
	DOCKER_CMD=(${QA_DOCKER})
else
	DOCKER_CMD=(bash "${HOME}/scripts/nas-docker.sh")
fi

built_image=0
failures=0

log() {
	printf '[cross-host-e2e] %s\n' "$*" >&2
}

evidence() {
	printf 'EVIDENCE %s\n' "$*"
}

fail() {
	printf 'FAIL %s\n' "$*" >&2
	failures=$((failures + 1))
}

dk() {
	"${DOCKER_CMD[@]}" "$@"
}

compose() {
	dk compose -p "${PROJECT}" -f "${COMPOSE_FILE}" "$@"
}

# Removes everything this run created. The compose project owns the stack, the
# probe carries the project label so the sweep finds it, and drydock's renamed
# backup containers keep their compose labels too. Safe to run repeatedly.
cleanup() {
	local ids
	# The probe is attached to the project network, so it goes first or the
	# network can't be removed.
	dk rm -f -v "${PROBE}" >/dev/null 2>&1 || true
	compose down -v --remove-orphans >/dev/null 2>&1 || true
	ids="$(dk ps -aq --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null || true)"
	if [ -n "${ids}" ]; then
		# shellcheck disable=SC2086 # one id per word
		dk rm -f -v ${ids} >/dev/null 2>&1 || true
	fi
	dk network rm "${PROJECT}_default" >/dev/null 2>&1 || true
	if [ "${built_image}" -eq 1 ] && [ -z "${QA_KEEP_IMAGE:-}" ]; then
		dk rmi "${IMAGE}" >/dev/null 2>&1 || true
	fi
}

# shellcheck disable=SC2317,SC2329 # invoked via trap
on_exit() {
	local status=$?
	trap - EXIT
	log "tearing down ${PROJECT}"
	cleanup
	exit "${status}"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

# js <expr> [args...]: run a JavaScript expression over the JSON on stdin (j)
# with the extra arguments as a. Exit status is the script's.
js() {
	node -e 'const fs=require("node:fs");const j=JSON.parse(fs.readFileSync(0,"utf8"));const a=process.argv.slice(1);'"$1" "${@:2}"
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

# api <GET|POST> <path> [confirm-action]: call the controller API from inside
# the stack's network, through the probe container.
api() {
	local method="$1" path="$2" confirm="${3:-}"
	# shellcheck disable=SC2016 # $QA_AUTH expands inside the probe container
	local cmd='curl -fsS -H "Authorization: Basic $QA_AUTH"'
	if [ "${method}" = "POST" ]; then
		if [ -n "${confirm}" ]; then
			cmd="${cmd} -H \"X-DD-Confirm-Action: ${confirm}\""
		fi
		cmd="${cmd} -X POST --data-raw ''"
	fi
	dk exec -e "QA_AUTH=${auth_b64}" "${PROBE}" sh -c "${cmd} ${API}${path}"
}

# cid <container name>: the controller's id for a container.
cid() {
	api GET /api/v1/containers | js 'const c=(j.data||[]).find((x)=>x.name===a[0]);if(!c)process.exit(1);console.log(c.id)' "$1"
}

# shellcheck disable=SC2317,SC2329 # invoked via poll
all_updates_visible() {
	api GET /api/v1/containers 2>/dev/null | js 'const l=j.data||[];process.exit(a.every((n)=>{const c=l.find((x)=>x.name===n);return c&&c.updateAvailable===true})?0:1)' \
		xh-ok-parent xh-ok-child xh-bad-parent xh-bad-child
}

# op_field <operation id> <field>
op_field() {
	api GET "/api/v1/update-operations/$1" 2>/dev/null | js 'const o=j.data??j;console.log(o[a[0]]??"")' "$2"
}

is_terminal() {
	case "$1" in
	succeeded | rolled-back | failed | expired | skipped-dependency) return 0 ;;
	*) return 1 ;;
	esac
}

is_active() {
	case "$1" in
	queued | in-progress) return 0 ;;
	*) return 1 ;;
	esac
}

# start_chain <parent name> <child name>: update the whole chain from its
# parent. Sets parent_op and child_op to the accepted operation ids.
start_chain() {
	local parent_id out
	parent_id="$(cid "$1")"
	out="$(api POST "/api/v1/dependency-groups/${parent_id}/update" dependency-group-update)"
	parent_op="$(printf '%s' "${out}" | js 'const e=j.accepted.find((x)=>x.containerName===a[0]);if(!e||e.wave!==0)process.exit(1);console.log(e.operationId)' "$1")" ||
		{
			fail "$1 was not accepted as wave 0: ${out}"
			return 1
		}
	child_op="$(printf '%s' "${out}" | js 'const e=j.accepted.find((x)=>x.containerName===a[0]);if(!e||e.wave!==1)process.exit(1);console.log(e.operationId)' "$2")" ||
		{
			fail "$2 was not accepted as wave 1: ${out}"
			return 1
		}
	log "accepted ${1} op ${parent_op} (wave 0), ${2} op ${child_op} (wave 1)"
}

# watch_chain: poll both operations until both are terminal. Fails the run when
# the child is seen in progress while the parent is still active. Sets
# parent_status and child_status.
watch_chain() {
	local waited=0
	while :; do
		parent_status="$(op_field "${parent_op}" status || true)"
		child_status="$(op_field "${child_op}" status || true)"
		if [ "${child_status}" = "in-progress" ] && is_active "${parent_status}"; then
			fail "child ${child_op} ran while parent ${parent_op} was still ${parent_status}"
			return 1
		fi
		if is_terminal "${parent_status}" && is_terminal "${child_status}"; then
			return 0
		fi
		if [ "${waited}" -ge "${TIMEOUT}" ]; then
			fail "operations did not finish: parent=${parent_status} child=${child_status}"
			return 1
		fi
		sleep "${POLL_INTERVAL}"
		waited=$((waited + POLL_INTERVAL))
	done
}

# image_of <container name>: image the container runs now.
image_of() {
	dk inspect -f '{{.Config.Image}}' "$1" 2>/dev/null || echo "?"
}

# image_is <container name> <tag>: the container runs the workload image at <tag>.
# An updated container's image reference carries the digest as well (<image>:<tag>@sha256:...).
image_is() {
	case "$(image_of "$1")" in
	"${WORKLOAD_IMAGE}:$2" | "${WORKLOAD_IMAGE}:$2@"*) return 0 ;;
	*) return 1 ;;
	esac
}

check_graph() {
	local deps preview ok_parent ok_child bad_parent bad_child
	ok_parent="$(cid xh-ok-parent)"
	ok_child="$(cid xh-ok-child)"
	bad_parent="$(cid xh-bad-parent)"
	bad_child="$(cid xh-bad-child)"

	deps="$(api GET /api/v1/containers/dependencies)"
	evidence "dependencies edges: $(printf '%s' "${deps}" | js 'console.log(JSON.stringify(j.edges))')"
	if printf '%s' "${deps}" | js 'const ok=(from,to)=>j.edges.some((e)=>e.from===from&&e.to===to&&e.fromAgent==="agent2"&&e.toAgent==="agent1"&&e.crossHost===true);process.exit(ok(a[0],a[1])&&ok(a[2],a[3])&&j.crossHostIgnored.length===0?0:1)' \
		"${ok_child}" "${ok_parent}" "${bad_child}" "${bad_parent}"; then
		log "PASS dependencies API shows both chains as agent2 -> agent1 cross-host edges"
	else
		fail "dependencies API is missing a cross-host edge (or reports crossHostIgnored): ${deps}"
	fi

	preview="$(api POST "/api/v1/containers/${ok_child}/update-chain-preview")"
	evidence "update-chain-preview waves: $(printf '%s' "${preview}" | js 'console.log(JSON.stringify(j.waves))')"
	if printf '%s' "${preview}" | js 'const w=j.waves;const first=w[0]&&w[0].containers.find((c)=>c.name==="xh-ok-parent");const second=w[1]&&w[1].containers.find((c)=>c.name==="xh-ok-child");const edge=(j.edges||[]).some((e)=>e.crossHost===true&&e.fromAgent==="agent2"&&e.toAgent==="agent1");process.exit(first&&first.agent==="agent1"&&second&&second.agent==="agent2"&&edge?0:1)'; then
		log "PASS update-chain preview orders the parent (agent1) before the child (agent2)"
	else
		fail "update-chain preview did not show parent then child with cross-host edge: ${preview}"
	fi
}

check_success_chain() {
	log "chain 1: updating xh-ok-parent -> xh-ok-child"
	start_chain xh-ok-parent xh-ok-child || return 0
	watch_chain || return 0
	local parent_done child_done child_created
	parent_done="$(op_field "${parent_op}" completedAt)"
	child_done="$(op_field "${child_op}" completedAt)"
	evidence "ok parent op ${parent_op}: status=${parent_status} completedAt=${parent_done}"
	evidence "ok child op ${child_op}: status=${child_status} completedAt=${child_done}"
	if [ "${parent_status}" != "succeeded" ] || [ "${child_status}" != "succeeded" ]; then
		fail "ok chain did not succeed: parent=${parent_status} child=${child_status}"
		return 0
	fi
	child_created="$(dk inspect -f '{{.Created}}' xh-ok-child 2>/dev/null || echo "")"
	evidence "ok child container created=${child_created}"
	if node -e 'const t=(s)=>Date.parse(s);const [pd,cd,cc]=process.argv.slice(1).map(t);process.exit([pd,cd,cc].every(Number.isFinite)&&pd<=cd&&pd<=cc?0:1)' \
		"${parent_done}" "${child_done}" "${child_created}"; then
		log "PASS the child updated only after the parent's operation completed"
	else
		fail "ordering not proven: parent completedAt=${parent_done} child completedAt=${child_done} child container created=${child_created}"
	fi
	if image_is xh-ok-parent "${NEW_TAG}" && image_is xh-ok-child "${NEW_TAG}"; then
		log "PASS both containers run ${WORKLOAD_IMAGE}:${NEW_TAG}"
	else
		fail "ok chain images: parent=$(image_of xh-ok-parent) child=$(image_of xh-ok-child)"
	fi
}

check_failure_chain() {
	log "chain 2: updating xh-bad-parent -> xh-bad-child (the parent's update fails)"
	start_chain xh-bad-parent xh-bad-child || return 0
	watch_chain || return 0
	local reason blocking_op
	reason="$(op_field "${child_op}" skippedDependencyReason)"
	blocking_op="$(op_field "${child_op}" blockingOperationId)"
	evidence "bad parent op ${parent_op}: status=${parent_status} lastError=$(op_field "${parent_op}" lastError)"
	evidence "bad child op ${child_op}: status=${child_status} reason=${reason} blockingOperationId=${blocking_op}"
	case "${parent_status}" in
	rolled-back | failed) log "PASS the parent's update ended ${parent_status}" ;;
	*) fail "bad parent should have failed or rolled back, got ${parent_status}" ;;
	esac
	if [ "${child_status}" = "skipped-dependency" ] && [ "${reason}" = "upstream-failed" ] && [ "${blocking_op}" = "${parent_op}" ]; then
		log "PASS the child ended skipped-dependency, blamed on the parent's operation"
	else
		fail "bad child should be skipped-dependency/upstream-failed blamed on ${parent_op}: status=${child_status} reason=${reason} blocking=${blocking_op}"
	fi
	if image_is xh-bad-parent "${OLD_TAG}" && image_is xh-bad-child "${OLD_TAG}"; then
		log "PASS both containers still run ${WORKLOAD_IMAGE}:${OLD_TAG}"
	else
		fail "bad chain images: parent=$(image_of xh-bad-parent) child=$(image_of xh-bad-child)"
	fi
}

# Docker Hub's anonymous pull limit makes the update itself fail, which is the
# registry's doing and not the ordering under test: report it as unverified.
exit_if_rate_limited() {
	local agent_logs
	agent_logs="$(compose logs --no-color agent1 agent2 2>&1 || true)"
	if grep -q 'toomanyrequests' <<<"${agent_logs}"; then
		echo "UNVERIFIED Docker Hub rate-limited the agents' pulls (toomanyrequests); retry later" >&2
		exit 3
	fi
}

if ! dk version >/dev/null 2>&1; then
	echo "UNVERIFIED no Docker engine reachable through: ${DOCKER_CMD[*]}" >&2
	exit 3
fi

cd "${REPO_ROOT}"
eval "$(node scripts/qa-credentials.mjs)"
auth_b64="$(printf 'admin:%s' "${DD_QA_ADMIN_PASSWORD}" | base64 | tr -d '\n')"
export DD_QA_IMAGE="${IMAGE}"

# A leftover from an interrupted run of the same project would collide.
cleanup

if [ -z "${QA_SKIP_BUILD:-}" ]; then
	log "building ${IMAGE}"
	dk build -t "${IMAGE}" .
	built_image=1
fi

log "starting ${PROJECT}"
compose up -d
dk run -d --name "${PROBE}" --label "com.docker.compose.project=${PROJECT}" \
	--network "${PROJECT}_default" --entrypoint sleep "${PROBE_IMAGE}" 3600 >/dev/null

if ! poll "${TIMEOUT}" all_updates_visible; then
	fail "the four workload containers never all showed an update through the controller"
	compose logs --no-color --tail 60 controller agent1 agent2 >&2 || true
	exit_if_rate_limited
	exit 1
fi
log "all four containers are visible through both agents with updates available"

check_graph
check_success_chain
check_failure_chain

if [ "${failures}" -gt 0 ]; then
	log "${failures} check(s) failed"
	compose logs --no-color --tail 80 controller agent1 agent2 >&2 || true
	exit_if_rate_limited
	exit 1
fi
log "PASS cross-host dependency ordering end to end"
