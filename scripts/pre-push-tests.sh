#!/usr/bin/env bash
# Scoped test gate for pre-push hook.
#
# Full suites and the 100% coverage thresholds run in CI (ci-verify.yml
# test-app / test-ui), not on the pushing machine. This gate only runs the
# tests related to files changed since the merge base with the push target,
# in the workspaces that changed, and runs them without coverage.
# scripts/pre-push-scope.mjs decides the base and the per-workspace mode.
#
# Repo-wide guard specs (ALWAYS_GUARDS in the scope script) also run whenever a
# workspace has a testable change. They read the source tree with fs, so
# `vitest related` never selects them; on 2026-12-15 5 uncoded JSON error
# replies reached integrate that way.
#
# For the full coverage run and the .coverage-gaps.json report, run
# ./scripts/pre-push-coverage.sh [app|ui|all] by hand.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
ROOT_DIR=$PWD
mkdir -p .coverage-logs

scope=$(node scripts/pre-push-scope.mjs)
scope_value() {
	printf '%s\n' "${scope}" | sed -n "s/^$1=//p"
}

base=$(scope_value base)
if [ -z "${base}" ]; then
	echo "Could not resolve the push target; running the full suites without coverage."
else
	echo "Scoped tests against merge base ${base}"
fi

failed=()
for workspace in app ui; do
	mode=$(scope_value "${workspace}")
	log_file="${ROOT_DIR}/.coverage-logs/${workspace}.log"
	case "${mode}" in
	none)
		echo "${workspace}: no changes, tests skipped (a package.json or lockfile change alone is left to the full suite in CI ci-verify)"
		continue
		;;
	related)
		related_files=()
		run_files=()
		while IFS=' ' read -r kind file; do
			case "${kind}" in
			related) related_files+=("${file}") ;;
			run) run_files+=("${file}") ;;
			esac
		done < <(node scripts/pre-push-scope.mjs --files "${workspace}")
		if [ ${#related_files[@]} -eq 0 ] && [ ${#run_files[@]} -eq 0 ]; then
			echo "${workspace}: no testable changes, tests skipped"
			continue
		fi
		echo "${workspace}: running tests related to changed files..."
		;;
	*)
		echo "${workspace}: running the full suite (no coverage)..."
		;;
	esac

	if (
		cd "${workspace}"
		: >"${log_file}"
		# errexit is off inside an `if` condition, so track failures by hand.
		status=0
		if [ "${mode}" = related ]; then
			if [ ${#related_files[@]} -gt 0 ]; then
				npx vitest related "${related_files[@]}" --run --passWithNoTests --maxWorkers=1 --reporter=dot >>"${log_file}" 2>&1 || status=1
			fi
			if [ ${#run_files[@]} -gt 0 ]; then
				npx vitest run "${run_files[@]}" --passWithNoTests --maxWorkers=1 --reporter=dot >>"${log_file}" 2>&1 || status=1
			fi
		else
			npx vitest run --maxWorkers=1 --reporter=dot >"${log_file}" 2>&1 || status=1
		fi
		exit "${status}"
	); then
		echo "${workspace}: tests passed"
	else
		echo "${workspace}: tests failed"
		echo "   vitest log: ${log_file}"
		failed+=("${workspace}")
	fi
done

if [ ${#failed[@]} -ne 0 ]; then
	echo ""
	echo "Tests failed in: ${failed[*]}. Fix them before pushing."
	exit 1
fi

echo "Scoped tests passed. CI runs the full suites with the coverage thresholds."
