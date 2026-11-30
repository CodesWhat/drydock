#!/usr/bin/env bash
# Probe a DAST target for a Vercel firewall challenge.
#
# The Vercel firewall (owned by ops, do not change it from here) answers some
# scanner traffic with a 429 challenge page carrying
# `x-vercel-mitigated: challenge`. ZAP exits 2 on those pages and Nuclei writes
# an empty report that its severity gate reads as "no findings". A scan of a
# challenge page proves nothing, so security-dast-web.yml probes first (and
# Nuclei probes again after the scan) instead of reporting a result.
#
# Env:
#   TARGET_URL    URL to probe (required)
#   TARGET_LABEL  human label used in annotations and the step summary
#   PROBE_PHASE   "preflight" (default) or "postscan"
#
# Writes `challenged=true|false` to $GITHUB_OUTPUT. In the preflight phase a
# challenge exits 1 on every trigger, scheduled runs included. The weekly run
# is this workflow's only automatic signal, so a green run that scanned nothing
# would read as healthy forever. The red run stands as the incident until ops
# exempts the scanner traffic at the Vercel firewall.
set -uo pipefail

: "${TARGET_URL:?TARGET_URL is required}"
label="${TARGET_LABEL:-${TARGET_URL}}"
phase="${PROBE_PHASE:-preflight}"
output="${GITHUB_OUTPUT:-/dev/null}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

headers="$(mktemp)"
status="000"

for _ in 1 2 3; do
  status="$(curl -sS -o /dev/null -D "${headers}" --max-time 30 \
    -A "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36" \
    -w '%{http_code}' "${TARGET_URL}" 2>/dev/null)" || status="000"
  if [ "${status}" != "000" ]; then
    break
  fi
  sleep "${PROBE_RETRY_DELAY:-5}"
done

mitigated="$({ grep -i '^x-vercel-mitigated:' "${headers}" || true; } | head -n 1 | tr -d '\r' | cut -d: -f2- | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
rm -f "${headers}"

if [ "${status}" = "000" ]; then
  echo "::warning::Challenge probe could not reach ${TARGET_URL} after 3 attempts; carrying on without it."
fi

if [ "${status}" = "429" ] || [ "${mitigated}" = "challenge" ]; then
  reason="HTTP ${status}, x-vercel-mitigated=${mitigated:-none}"
  echo "challenged=true" >> "${output}"

  if [ "${phase}" = "postscan" ]; then
    echo "::error::${label}: ${TARGET_URL} served a Vercel firewall challenge after the scan (${reason}). The scan may have hit challenge pages, so an empty report is not a clean result."
    {
      echo "### DAST: ${label} (post-scan challenge)"
      echo "- ${TARGET_URL} served a Vercel firewall challenge after the scan."
      echo "- Probe response: ${reason}"
      echo "- The scan may have been challenged part way through, so an empty report can't be read as clean. The severity gate fails this run."
    } >> "${summary}"
    exit 0
  fi

  echo "::error::${label} scan skipped: ${TARGET_URL} served a Vercel firewall challenge (${reason}). Scan results would not reflect the site, so the scan, report and SARIF steps are skipped and this run fails. The firewall is owned by ops, who need to exempt the scanner traffic."
  {
    echo "### DAST: ${label} (skipped)"
    echo "- Scan skipped because of a Vercel firewall challenge."
    echo "- Target: ${TARGET_URL}"
    echo "- Probe response: ${reason}"
    echo "- No report or SARIF was produced, so this run says nothing about the site, and the run is failed on purpose so it can't read as healthy. Ops owns the Vercel firewall and needs to exempt this scanner's traffic."
  } >> "${summary}"

  exit 1
else
  echo "Probe OK (${phase}): ${TARGET_URL} answered HTTP ${status} with no challenge."
  echo "challenged=false" >> "${output}"
fi
