#!/usr/bin/env bash
set -euo pipefail

: "${BASE_BRANCH:?Set BASE_BRANCH to the resolved integration branch}"
: "${GH_REPO:?Set GH_REPO to the repository}"

integration_head=$(git rev-parse HEAD)
git add -- ui/src/locales
if git diff --cached --quiet; then
	echo 'No translation changes to publish.'
	exit 0
fi

git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git switch -c crowdin-download
git commit -m 'chore(i18n): sync translations from Crowdin'
download_head=$(git rev-parse HEAD)

# Merge the integration baseline before applying the fresh download, so
# squash-merged branches do not replay locale changes that already landed.
# Conflicts and concurrent remote updates fail before any history is replaced.
#
# The branch is a disposable carrier for translations. Once it holds commits
# that are not chore(i18n) commits (main's release-sync squashes, for example),
# merging the integration head conflicts on every run. Those commits are not
# translation work, so rebuild the branch from the fresh download and replace
# the remote ref, guarded by a lease on the head we inspected. The ruleset on
# l10n_crowdin blocks deletion only, so a lease-guarded force push is allowed.
remote_ref=$(git ls-remote --heads origin refs/heads/l10n_crowdin)
publish=true
push_args=()
if [ -n "$remote_ref" ]; then
	git fetch origin refs/heads/l10n_crowdin
	remote_head=$(git rev-parse FETCH_HEAD)
	foreign=$(git rev-list --no-merges --invert-grep --grep='^chore(i18n)' \
		"${integration_head}..${remote_head}")
	if [ -n "$foreign" ]; then
		echo 'l10n_crowdin carries non-i18n commits; rebuilding it from the Crowdin download.'
		git switch -c l10n_crowdin "$download_head"
		push_args=("--force-with-lease=l10n_crowdin:${remote_head}")
	else
		git switch -c l10n_crowdin FETCH_HEAD
		git merge --no-edit -m 'chore(i18n): sync integration baseline' "$integration_head"
		git cherry-pick --empty=drop "$download_head"
		if git diff --quiet "$remote_head" HEAD; then
			echo 'Localization branch content unchanged.'
			publish=false
		fi
	fi
else
	git switch -c l10n_crowdin "$download_head"
fi
if [ "$publish" = true ]; then
	git push ${push_args[@]+"${push_args[@]}"} origin HEAD:refs/heads/l10n_crowdin
fi

pulls="repos/${GH_REPO}/pulls"
existing=$(gh api --method GET "$pulls" -f state=open \
	-f "head=${GH_REPO%%/*}:l10n_crowdin" -f "base=${BASE_BRANCH}" --jq '.[0].number // empty')
if [ -n "$existing" ]; then
	pr=$existing
else
	pr=$(gh api --method POST "$pulls" -f "base=${BASE_BRANCH}" -f head=l10n_crowdin \
		-f 'title=chore(i18n): sync translations from Crowdin' \
		-f 'body=Automated sync from Crowdin. Review wording, then merge.' --jq .number)
fi
gh api --method GET "${pulls}/${pr}" --jq '{url: .html_url, head: .head.ref, base: .base.ref}'
printf '%s' '{"labels":["translations","crowdin"]}' |
	gh api --method POST "repos/${GH_REPO}/issues/${pr}/labels" --input - --silent
