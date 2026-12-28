import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  evaluateBaseline,
  formatBaselineReport,
  loadBaseline,
  lowerBaseline,
} from './qlty-smells-baseline.mjs';

const gate = fileURLToPath(new URL('./qlty-smells-gate.mjs', import.meta.url));
const committedBaseline = fileURLToPath(new URL('./qlty-smells-baseline.json', import.meta.url));

const baseline = { total: 10, categories: { 'qlty:a': 6, 'qlty:b': 4 } };

test('loadBaseline rejects malformed files', () => {
  assert.throws(() => loadBaseline('{"total":"x","categories":{}}'));
  assert.throws(() => loadBaseline('{"total":1}'));
  assert.throws(() => loadBaseline('{"total":1,"categories":{"qlty:a":-1}}'));
});

test('the committed baseline is internally consistent', () => {
  const committed = loadBaseline(readFileSync(committedBaseline, 'utf8'));
  const sum = Object.values(committed.categories).reduce((left, right) => left + right, 0);
  assert.equal(committed.total, sum);
});

test('over the baseline total fails', () => {
  const result = evaluateBaseline(
    { total: 11, categories: { 'qlty:a': 6, 'qlty:b': 4 } },
    baseline,
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.exceeded, [{ label: 'total', now: 11, ceiling: 10 }]);
});

test('equal to the baseline passes with nothing to report', () => {
  const result = evaluateBaseline(
    { total: 10, categories: { 'qlty:a': 6, 'qlty:b': 4 } },
    baseline,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(formatBaselineReport(result, 'baseline.json'), []);
});

test('under the baseline passes and prints the exact lower numbers', () => {
  const result = evaluateBaseline({ total: 8, categories: { 'qlty:a': 5, 'qlty:b': 3 } }, baseline);
  assert.equal(result.ok, true);
  const lines = formatBaselineReport(result, 'baseline.json');
  assert.ok(lines.includes('- total: 10 -> 8'));
  assert.ok(lines.includes('- qlty:a: 6 -> 5'));
  assert.ok(lines.includes('- qlty:b: 4 -> 3'));
});

test('a category over its ceiling fails even when the total is lower', () => {
  const result = evaluateBaseline({ total: 9, categories: { 'qlty:a': 7, 'qlty:b': 2 } }, baseline);
  assert.equal(result.ok, false);
  assert.deepEqual(result.exceeded, [{ label: 'qlty:a', now: 7, ceiling: 6 }]);
});

test('a rule missing from the baseline has a ceiling of zero', () => {
  const result = evaluateBaseline(
    { total: 10, categories: { 'qlty:a': 5, 'qlty:b': 4, 'qlty:new': 1 } },
    baseline,
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.exceeded, [{ label: 'qlty:new', now: 1, ceiling: 0 }]);
});

test('lowerBaseline only lowers', () => {
  assert.deepEqual(
    lowerBaseline({ total: 8, categories: { 'qlty:a': 5, 'qlty:b': 3 } }, baseline),
    {
      total: 8,
      categories: { 'qlty:a': 5, 'qlty:b': 3 },
    },
  );
  assert.deepEqual(
    lowerBaseline({ total: 12, categories: { 'qlty:a': 9, 'qlty:b': 3 } }, baseline),
    {
      total: 10,
      categories: { 'qlty:a': 6, 'qlty:b': 3 },
    },
  );
});

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// End to end: a fake `qlty` on PATH emits SARIF with the requested rule counts.
function runGate(counts, baselineValue, extraArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), 'smells-gate-'));
  tempDirs.push(dir);
  const results = Object.entries(counts).flatMap(([ruleId, count]) =>
    Array.from({ length: count }, () => ({ ruleId })),
  );
  const fake = join(dir, 'qlty');
  writeFileSync(
    fake,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(
      JSON.stringify({ runs: [{ results }] }),
    )});\n`,
  );
  chmodSync(fake, 0o755);
  const baselinePath = join(dir, 'baseline.json');
  writeFileSync(baselinePath, JSON.stringify(baselineValue));
  const run = spawnSync(
    process.execPath,
    [gate, '--scope=all', `--baseline=${baselinePath}`, ...extraArgs],
    { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
  );
  return { run, baselinePath };
}

test('gate exits 1 over the baseline and leaves the file alone', () => {
  const { run, baselinePath } = runGate({ 'qlty:a': 7, 'qlty:b': 4 }, baseline, [
    '--update-baseline',
  ]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /qlty:a: 7 > 6/u);
  assert.deepEqual(JSON.parse(readFileSync(baselinePath, 'utf8')), baseline);
});

test('gate exits 0 at the baseline', () => {
  const { run } = runGate({ 'qlty:a': 6, 'qlty:b': 4 }, baseline);
  assert.equal(run.status, 0);
  assert.doesNotMatch(run.stdout, /below the baseline/u);
});

test('gate exits 0 under the baseline and prints the ratchet message', () => {
  const { run, baselinePath } = runGate({ 'qlty:a': 5, 'qlty:b': 4 }, baseline);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /below the baseline/u);
  assert.match(run.stdout, /- total: 10 -> 9/u);
  assert.deepEqual(JSON.parse(readFileSync(baselinePath, 'utf8')), baseline);
});

test('--update-baseline writes the lower numbers', () => {
  const { run, baselinePath } = runGate({ 'qlty:a': 5, 'qlty:b': 3 }, baseline, [
    '--update-baseline',
  ]);
  assert.equal(run.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(baselinePath, 'utf8')), {
    total: 8,
    categories: { 'qlty:a': 5, 'qlty:b': 3 },
  });
});
