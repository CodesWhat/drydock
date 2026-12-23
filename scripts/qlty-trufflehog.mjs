// Runs TruffleHog for Qlty and drops findings that were reviewed by hand and
// listed in qlty-trufflehog-reviewed.json. A finding is dropped only when its
// detector, repo-relative path and value hash all match an entry. Anything
// unexpected exits 1, which Qlty treats as a failed lint.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FOUND = 183;
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const listPath = join(root, 'scripts', 'qlty-trufflehog-reviewed.json');
const fields = 'detector,path,reason,sha256';

// Messages here must never carry finding or list content.
class LintError extends Error {}

const keyOf = (detector, path, sha256) => JSON.stringify([detector, path, sha256]);
const repoPath = (file) => relative(root, resolve(file)).split(sep).join('/');

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new LintError(`${what} is not valid JSON`);
  }
}

function isValidEntry(entry) {
  if (
    Object.keys(entry ?? {})
      .sort()
      .join() !== fields
  )
    return false;
  const filled = Object.values(entry).every((field) => typeof field === 'string' && field !== '');
  return (
    filled && /^[0-9a-f]{64}$/u.test(entry.sha256) && !/[*?]/u.test(entry.detector + entry.path)
  );
}

function loadList() {
  const list = parseJson(readFileSync(listPath, 'utf8'), 'the reviewed list');
  if (!Array.isArray(list)) throw new LintError('the reviewed list is not an array');
  const entries = new Map();
  list.forEach((entry, index) => {
    if (!isValidEntry(entry)) throw new LintError(`reviewed entry ${index} is malformed`);
    if (!existsSync(join(root, entry.path))) {
      throw new LintError(`reviewed entry ${index} is stale, no such file: ${entry.path}`);
    }
    entries.set(keyOf(entry.detector, entry.path, entry.sha256), entry);
  });
  if (entries.size !== list.length) throw new LintError('the reviewed list has duplicates');
  return entries;
}

function parseFinding(line) {
  const finding = parseJson(line, 'a TruffleHog output line');
  const file = finding?.SourceMetadata?.Data?.Filesystem?.file;
  const { DetectorName: detector, Raw: raw, RawV2: rawV2 } = finding ?? {};
  if (![file, detector, raw].every((field) => typeof field === 'string' && field !== '')) {
    throw new LintError('a TruffleHog output line is not a finding');
  }
  const value = rawV2 ? `${raw}\0${rawV2}` : raw;
  const sha256 = createHash('sha256').update(value).digest('hex');
  return { line, key: keyOf(detector, repoPath(file), sha256) };
}

function scan(args) {
  const result = spawnSync('trufflehog', args, {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (result.error) throw new LintError(`could not run TruffleHog: ${result.error.code}`);
  if (result.status !== 0 && result.status !== FOUND) {
    throw new LintError(`TruffleHog failed (${result.signal ?? `exit ${result.status}`})`);
  }
  const findings = result.stdout.split('\n').filter(Boolean).map(parseFinding);
  if ((result.status === FOUND) !== findings.length > 0) {
    throw new LintError('TruffleHog exit status does not match its output');
  }
  return findings;
}

// An entry for a scanned file that matched nothing means the value changed or
// went away, so the review no longer applies.
function assertNoStaleEntries(entries, findings, args) {
  const targets = args
    .slice(1)
    .filter((arg) => !arg.startsWith('-'))
    .map(repoPath);
  const scanned = (path) =>
    targets.some((target) => target === '' || path === target || path.startsWith(`${target}/`));
  const matched = new Set(findings.map((finding) => finding.key));
  for (const [key, entry] of entries) {
    if (scanned(entry.path) && !matched.has(key)) {
      throw new LintError(`stale reviewed entry: ${entry.detector} in ${entry.path}`);
    }
  }
}

function main(args) {
  const entries = loadList();
  const findings = scan(args);
  assertNoStaleEntries(entries, findings, args);
  const kept = findings.filter((finding) => !entries.has(finding.key));
  for (const finding of kept) process.stdout.write(`${finding.line}\n`);
  return kept.length > 0 ? FOUND : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  const reason =
    error instanceof LintError ? error.message : `unexpected ${error.code ?? error.name}`;
  process.stderr.write(`qlty-trufflehog: ${reason}\n`);
  process.exitCode = 1;
}
