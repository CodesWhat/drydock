#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repo = 'CodesWhat/drydock';

function reviewedSummary(body, head) {
  const matches = [...body.matchAll(/<!--\s*final_review_risk_coverage:\s*(.*?)\s*-->/gsu)];
  if (matches.length !== 1) return false;
  try {
    const coverage = JSON.parse(matches[0][1]);
    return (
      coverage.kind === 'reviewed' &&
      coverage.sourceCommitId === head &&
      coverage.coveredCommitId === head &&
      !coverage.pathFiltersExcludedFiles
    );
  } catch {
    return false;
  }
}

function requiredChecks(rules) {
  const contexts = new Set();
  const tools = new Set();
  for (const { type, parameters } of rules) {
    if (type === 'required_status_checks') {
      for (const check of parameters.required_status_checks) contexts.add(check.context);
    }
    if (type === 'code_scanning') {
      for (const scanner of parameters.code_scanning_tools) tools.add(scanner.tool);
    }
  }
  return { contexts, tools };
}

function checkPending(pr, rules, allowedSkips) {
  const { contexts, tools } = requiredChecks(rules);
  const pending = [];
  if (!contexts.size) pending.push('No required contexts returned');
  const results = new Map();
  for (const check of pr.statusCheckRollup) {
    const name = check.name ?? check.context;
    const values = results.get(name) ?? [];
    values.push(check.__typename === 'CheckRun' ? check.conclusion : check.state);
    results.set(name, values);
  }
  for (const name of new Set([...contexts, ...tools])) {
    const values = results.get(name) ?? [];
    const allowed = !tools.has(name) && allowedSkips.includes(name) && values[0] === 'SKIPPED';
    if (values.length !== 1 || !(values[0] === 'SUCCESS' || allowed)) pending.push(name);
  }
  return pending;
}

// Review metadata is evidence only. The repository and approval gates still apply.
export function assessGates({
  pr,
  rules,
  comments = [],
  reviews = [],
  expectedHead,
  allowedSkips = [],
}) {
  const pending = checkPending(pr, rules, allowedSkips);
  if (!expectedHead || pr.headRefOid !== expectedHead) pending.push('Head changed');
  if (pr.state !== 'OPEN' || pr.isDraft !== false) pending.push('Not an open, ready PR');
  if (pr.mergeable !== 'MERGEABLE' || pr.mergeStateStatus !== 'CLEAN') pending.push('Merge state');
  if (pr.reviewDecision !== 'APPROVED') pending.push('Approval');
  const bodies = [...comments, ...reviews]
    .filter((entry) => entry.user?.login === 'coderabbitai[bot]')
    .map((entry) => entry.body ?? '');
  const quota = bodies.some((body) => /rate limit(?:ed| exceeded)|quota exceeded/iu.test(body));
  const summaryReviewed =
    !quota &&
    pr.headRefOid === expectedHead &&
    bodies.some((body) => reviewedSummary(body, expectedHead));
  return { ready: pending.length === 0, pending, quota, summaryReviewed };
}

export function hasCurrentApproval(reviews, author, head) {
  const decisions = new Map();
  for (const review of reviews) {
    const login = review.user?.login;
    if (!login || login === author || login.endsWith('[bot]')) continue;
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) {
      decisions.set(login, review.state === 'APPROVED' && review.commit_id === head);
    }
  }
  return Boolean(author) && [...decisions.values()].includes(true);
}

function gh(...args) {
  return JSON.parse(
    execFileSync('gh', args, { encoding: 'utf8', timeout: 45000, maxBuffer: 16 * 1024 * 1024 }),
  );
}

function inspect(number, expectedHead, allowedSkips) {
  if (!/^\d+$/u.test(number ?? '') || !/^[a-f0-9]{40}$/u.test(expectedHead ?? '')) {
    throw new Error(
      'Usage: node scripts/release-pr-gates.mjs PR expected-full-sha [allowed-skipped-context ...]',
    );
  }
  const fields =
    'headRefOid,baseRefName,isDraft,state,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,url,author';
  const readPr = () => gh('pr', 'view', number, '--repo', repo, '--json', fields);
  const { baseRefName } = readPr();
  const api = (path) =>
    gh('api', '--paginate', '--slurp', `repos/${repo}/${path}?per_page=100`).flat();
  const rules = api(`rules/branches/${encodeURIComponent(baseRefName)}`);
  const comments = api(`issues/${number}/comments`);
  const reviews = api(`pulls/${number}/reviews`);
  const pr = readPr();
  if (pr.baseRefName !== baseRefName) throw new Error('Base changed during inspection');
  const result = assessGates({ pr, rules, comments, reviews, expectedHead, allowedSkips });
  const approved = hasCurrentApproval(reviews, pr.author.login, expectedHead);
  if (!approved) result.pending.push('Non-author approval on expected commit');
  result.ready = result.pending.length === 0;
  console.log(JSON.stringify({ url: pr.url, head: pr.headRefOid, ...result }, null, 2));
  if (!result.ready) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  inspect(process.argv[2], process.argv[3], process.argv.slice(4));
}
