#!/bin/bash
# Resolve the integration branch a scheduled run should check out.
#
# Scheduled workflows only fire from the default branch, so a weekly job that
# wants the active dev line has to find it at run time. This is the same
# resolution i18n-crowdin.yml does inline: the highest dev/vX.Y on origin,
# sorted numerically so dev/v1.10 beats dev/v1.9, falling back to the default
# branch in the window between a GA and the next dev branch.
#
# Inputs (environment):
#   REQUESTED_REF   Optional explicit branch from a workflow_dispatch input. It
#                   is untrusted. Only `main` or `dev/vX.Y` is accepted, and the
#                   value is never echoed back into a workflow command.
#   DEFAULT_BRANCH  Fallback when origin has no dev/vX.Y branch. Defaults to main.
#   GITHUB_OUTPUT   File that receives `name=<branch>`.

set -euo pipefail

requested="${REQUESTED_REF:-}"
default_branch="${DEFAULT_BRANCH:-main}"

if [ -n "${requested}" ]; then
	if ! [[ ${requested} =~ ^(dev/v[0-9]+\.[0-9]+|main)$ ]]; then
		echo '::error::ref must be main or dev/vX.Y (matching ^dev/v[0-9]+\.[0-9]+$|^main$).'
		exit 1
	fi
	echo "name=${requested}" >>"${GITHUB_OUTPUT}"
	echo "Using requested branch ${requested}."
	exit 0
fi

# Guard only grep's no-match result: under pipefail a bare no-match grep would
# abort the assignment before the fallback below runs, but a failing ls-remote
# must still fail the step rather than quietly fall back to the default branch.
#
# ls-remote matches its pattern as a ref suffix, so a nested ref such as
# refs/heads/archive/refs/heads/dev/v9.9 is listed too. Split each line into
# SHA and full ref, keep only refs that are exactly refs/heads/dev/vX.Y, and
# only then strip the prefix.
base="$(git ls-remote --heads origin 'refs/heads/dev/v*' |
	awk -F '\t' '{ print $2 }' |
	{ grep -E '^refs/heads/dev/v[0-9]+\.[0-9]+$' || true; } |
	sed 's#^refs/heads/##' |
	sort -t/ -k2 -V |
	tail -1)"

if [ -z "${base}" ]; then
	base="${default_branch}"
	echo "No dev/vX.Y branch on origin, falling back to ${base}."
fi

echo "name=${base}" >>"${GITHUB_OUTPUT}"
echo "Resolved ${base}."
