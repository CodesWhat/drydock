import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const scriptPath = path.join(process.cwd(), 'scripts', 'aggregate-stryker-score.mjs');

function createMutationReport(rootDir, artifactName, mutantStatuses) {
  const reportDir = path.join(rootDir, artifactName, 'mutation');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, 'mutation.json'),
    `${JSON.stringify(
      {
        files: {
          'src/example.ts': {
            mutants: mutantStatuses.map((status, index) => ({
              id: String(index),
              mutatorName: 'ArithmeticOperator',
              replacement: '0',
              status,
            })),
          },
        },
        framework: {
          name: 'vitest',
        },
        thresholds: {
          break: 65,
          high: 80,
          low: 70,
        },
      },
      null,
      2,
    )}\n`,
  );
}

// Writes a report whose mutants are { status, static } pairs, under Stryker's real
// artifact naming (mutation-report-<shard>-<runId>-<attempt>) so shard names resolve.
function createStaticReport(rootDir, shard, mutants, meta) {
  const reportDir = path.join(rootDir, `mutation-report-${shard}-100-1`);
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, 'mutation.json'),
    JSON.stringify({
      files: {
        'src/example.ts': {
          mutants: mutants.map(([status, isStatic], index) => ({
            id: String(index),
            mutatorName: 'StringLiteral',
            replacement: '""',
            status,
            ...(isStatic ? { static: true } : {}),
          })),
        },
      },
    }),
  );
  if (meta) {
    fs.writeFileSync(path.join(reportDir, 'shard-meta.json'), JSON.stringify(meta));
  }
}

function aggregateArgs(tmpDir, inputDir, extra = []) {
  return [
    '--input',
    inputDir,
    '--summary-out',
    path.join(tmpDir, 'summary.json'),
    '--score-out',
    path.join(tmpDir, 'score.json'),
    ...extra,
  ];
}

test('ignore_static marker excludes static survivors from the score and counts them separately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-static-'));
  const inputDir = path.join(tmpDir, 'mutation');
  createStaticReport(
    inputDir,
    'app-ops-store-rest',
    [
      ['Killed', false],
      ['Survived', false],
      ['Survived', true],
      ['Survived', true],
      ['NoCoverage', true],
    ],
    { ignoreStatic: true },
  );

  const result = runScript(aggregateArgs(tmpDir, inputDir));
  assert.equal(result.status, 0, result.stderr);

  const summary = JSON.parse(fs.readFileSync(path.join(tmpDir, 'summary.json'), 'utf8'));
  assert.equal(summary.totals.staticSurvivors, 2);
  assert.equal(summary.totals.survived, 1);
  assert.equal(summary.totals.noCoverage, 1);
  assert.equal(summary.totals.valid, 3);
  assert.equal(summary.totals.mutationScore, 33.33);
  assert.equal(summary.reports[0].shard, 'app-ops-store-rest');
  assert.equal(summary.reports[0].ignoreStatic, true);
  assert.equal(summary.reports[0].staticSurvivors, 2);

  assert.match(result.stdout, /Mutation score 33\.33 \(1\/3\)/);
  assert.match(result.stdout, /Static survivors excluded: 2\./);
  assert.match(result.stdout, /app-ops-store-rest/);
});

test('static survivors still count on shards that did not ignore static mutants', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-nostatic-'));
  const inputDir = path.join(tmpDir, 'mutation');
  createStaticReport(inputDir, 'app-ops-store-container', [
    ['Killed', false],
    ['Survived', true],
  ]);

  const result = runScript(aggregateArgs(tmpDir, inputDir));
  assert.equal(result.status, 0, result.stderr);

  const summary = JSON.parse(fs.readFileSync(path.join(tmpDir, 'summary.json'), 'utf8'));
  assert.equal(summary.totals.staticSurvivors, 0);
  assert.equal(summary.totals.survived, 1);
  assert.equal(summary.totals.mutationScore, 50);
});

test('--ignore-static-shards applies to reports that predate the marker', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-flag-'));
  const inputDir = path.join(tmpDir, 'mutation');
  createStaticReport(inputDir, 'ui-composables-go', [
    ['Killed', false],
    ['Survived', true],
  ]);
  createStaticReport(inputDir, 'ui-composables-pz', [
    ['Killed', false],
    ['Survived', true],
  ]);

  const result = runScript(
    aggregateArgs(tmpDir, inputDir, ['--ignore-static-shards', 'ui-composables-go']),
  );
  assert.equal(result.status, 0, result.stderr);

  const summary = JSON.parse(fs.readFileSync(path.join(tmpDir, 'summary.json'), 'utf8'));
  assert.equal(summary.totals.staticSurvivors, 1);
  assert.equal(summary.totals.survived, 1);
  const byShard = Object.fromEntries(summary.reports.map((report) => [report.shard, report]));
  assert.equal(byShard['ui-composables-go'].ignoreStatic, true);
  assert.equal(byShard['ui-composables-pz'].ignoreStatic, false);
});

test('per-shard table ranks shards by non-static survivors', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-rank-'));
  const inputDir = path.join(tmpDir, 'mutation');
  createStaticReport(
    inputDir,
    'few',
    [
      ['Killed', false],
      ['Survived', false],
      ['Survived', true],
      ['Survived', true],
      ['Survived', true],
    ],
    { ignoreStatic: true },
  );
  createStaticReport(inputDir, 'many', [
    ['Survived', false],
    ['Survived', false],
    ['Survived', false],
  ]);

  const result = runScript(aggregateArgs(tmpDir, inputDir));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.indexOf('many') < result.stdout.indexOf('few'), result.stdout);
  assert.match(
    result.stdout,
    /shard\s+\|\s+score\s+\|\s+survived\s+\|\s+static excluded\s+\|\s+no coverage/,
  );

  const summarize = runScript(['--summarize', path.join(tmpDir, 'summary.json')]);
  assert.equal(summarize.status, 0, summarize.stderr);
  assert.match(summarize.stdout, /Static survivors excluded: 3\./);
  assert.ok(summarize.stdout.indexOf('many') < summarize.stdout.indexOf('few'));
});

function runScript(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
  });
}

// Writes a report with several files, each given as [path, statuses]. Used for files the
// mutate globs exclude that an old incremental baseline carried forward.
function createMultiFileReport(rootDir, shard, filesByPath) {
  const reportDir = path.join(rootDir, `mutation-report-${shard}-100-1`);
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, 'mutation.json'),
    JSON.stringify({
      files: Object.fromEntries(
        filesByPath.map(([filePath, statuses]) => [
          filePath,
          {
            mutants: statuses.map((status, index) => ({
              id: `${filePath}-${index}`,
              mutatorName: 'StringLiteral',
              replacement: '""',
              status,
            })),
          },
        ]),
      ),
    }),
  );
}

test('files outside the mutate globs are dropped from the score and counted as stale', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-stale-'));
  const inputDir = path.join(tmpDir, 'mutation');
  createMultiFileReport(inputDir, 'app-orch-trigger-docker', [
    ['triggers/providers/docker/Docker.ts', ['Killed', 'Survived']],
    ['triggers/providers/docker/Docker.test.helpers.ts', ['Survived', 'Survived', 'Survived']],
    ['triggers/providers/docker/Docker.test.ts', ['Survived']],
    ['triggers/providers/docker/Docker.fuzz.test.ts', ['NoCoverage']],
    ['triggers/types.d.ts', ['Survived']],
    ['triggers/Docker.typecheck.ts', ['Survived']],
    ['test/helpers.ts', ['Survived', 'Survived']],
  ]);
  createMultiFileReport(inputDir, 'app-core-agent', [['agent/index.ts', ['Killed']]]);

  const result = runScript(aggregateArgs(tmpDir, inputDir));
  assert.equal(result.status, 0, result.stderr);

  const summary = JSON.parse(fs.readFileSync(path.join(tmpDir, 'summary.json'), 'utf8'));
  assert.equal(summary.totals.staleExcluded, 9);
  assert.equal(summary.totals.survived, 1);
  assert.equal(summary.totals.noCoverage, 0);
  assert.equal(summary.totals.valid, 3);
  assert.equal(summary.totals.mutationScore, 66.67);
  const byShard = Object.fromEntries(summary.reports.map((report) => [report.shard, report]));
  assert.equal(byShard['app-orch-trigger-docker'].staleExcluded, 9);
  assert.equal(byShard['app-core-agent'].staleExcluded, 0);

  assert.match(result.stdout, /Mutation score 66\.67 \(2\/3\)/);
  assert.match(result.stdout, /Stale excluded \(files outside the mutate globs\): 9\./);
  assert.ok(
    result.stdout.indexOf('Static survivors excluded') <
      result.stdout.indexOf('Stale excluded (files outside the mutate globs)'),
    result.stdout,
  );
  assert.match(result.stdout, /\|\s*stale excluded\s*\|/);
});

test('real source files that merely contain test in the name still count', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-keep-'));
  const inputDir = path.join(tmpDir, 'mutation');
  createMultiFileReport(inputDir, 'keep', [
    ['api/contest.ts', ['Survived']],
    ['api/attest/index.ts', ['Survived']],
    ['latest.test-utils.ts', ['Survived']],
    ['watchers/test/mock.ts', ['Survived']],
  ]);

  const result = runScript(aggregateArgs(tmpDir, inputDir));
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(fs.readFileSync(path.join(tmpDir, 'summary.json'), 'utf8'));
  assert.equal(summary.totals.staleExcluded, 0);
  assert.equal(summary.totals.survived, 4);
});

test('allows partial aggregation when missing reports stay within --max-missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-score-'));
  const inputDir = path.join(tmpDir, 'artifacts', 'mutation');
  const summaryOut = path.join(tmpDir, 'artifacts', 'aggregate', 'summary.json');
  const scoreOut = path.join(tmpDir, 'artifacts', 'aggregate', 'mutation-score.json');

  createMutationReport(inputDir, 'mutation-report-app-ops-1', ['Killed', 'Killed', 'Survived']);

  const result = runScript([
    '--input',
    inputDir,
    '--expected-count',
    '2',
    '--max-missing',
    '2',
    '--summary-out',
    summaryOut,
    '--score-out',
    scoreOut,
  ]);

  assert.equal(result.status, 0, result.stderr);

  const summary = JSON.parse(fs.readFileSync(summaryOut, 'utf8'));
  assert.equal(summary.expectedReportCount, 2);
  assert.equal(summary.shardsRun, 1);
  assert.equal(summary.shardsTotal, 2);
  assert.equal(summary.isAcceptable, true);
  assert.equal(summary.missingReportCount, 1);
  assert.equal(summary.isComplete, false);
  assert.equal(summary.mutationReportCount, 1);
  assert.equal(summary.totals.detected, 2);
  assert.equal(summary.totals.valid, 3);
  assert.equal(summary.totals.mutationScore, 66.67);
});

test('markdown summary calls out partial aggregates', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-summary-'));
  const inputDir = path.join(tmpDir, 'artifacts', 'mutation');
  const summaryOut = path.join(tmpDir, 'artifacts', 'aggregate', 'summary.json');
  const scoreOut = path.join(tmpDir, 'artifacts', 'aggregate', 'mutation-score.json');

  createMutationReport(inputDir, 'mutation-report-app-ops-1', ['Killed', 'Survived']);

  const aggregate = runScript([
    '--input',
    inputDir,
    '--expected-count',
    '3',
    '--max-missing',
    '2',
    '--summary-out',
    summaryOut,
    '--score-out',
    scoreOut,
  ]);

  assert.equal(aggregate.status, 0, aggregate.stderr);

  const summarize = runScript(['--summarize', summaryOut]);

  assert.equal(summarize.status, 0, summarize.stderr);
  assert.match(summarize.stdout, /Shards run: 1 \/ 3\./);
  assert.match(summarize.stdout, /Reports aggregated: 1 \/ 3 expected\./);
  assert.match(summarize.stdout, /Status: PARTIAL \(2 reports missing\)\./);
});

test('fails but still writes a summary when no reports are available', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-empty-'));
  const inputDir = path.join(tmpDir, 'artifacts', 'mutation');
  const summaryOut = path.join(tmpDir, 'artifacts', 'aggregate', 'summary.json');
  const scoreOut = path.join(tmpDir, 'artifacts', 'aggregate', 'mutation-score.json');

  fs.mkdirSync(inputDir, { recursive: true });

  const result = runScript([
    '--input',
    inputDir,
    '--expected-count',
    '4',
    '--max-missing',
    '4',
    '--summary-out',
    summaryOut,
    '--score-out',
    scoreOut,
  ]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No mutation\.json files found/);

  const summary = JSON.parse(fs.readFileSync(summaryOut, 'utf8'));
  assert.equal(summary.mutationReportCount, 0);
  assert.equal(summary.shardsRun, 0);
  assert.equal(summary.shardsTotal, 4);
  assert.equal(summary.expectedReportCount, 4);
  assert.equal(summary.missingReportCount, 4);
  assert.equal(summary.isComplete, false);
  assert.equal(summary.isAcceptable, false);
  assert.equal(summary.totals.mutationScore, 0);
});

test('fails when more shards are missing than --max-missing allows', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-toomany-'));
  const inputDir = path.join(tmpDir, 'artifacts', 'mutation');
  const summaryOut = path.join(tmpDir, 'artifacts', 'aggregate', 'summary.json');
  const scoreOut = path.join(tmpDir, 'artifacts', 'aggregate', 'mutation-score.json');

  createMutationReport(inputDir, 'mutation-report-app-ops-1', ['Killed', 'Survived']);

  const result = runScript([
    '--input',
    inputDir,
    '--expected-count',
    '4',
    '--max-missing',
    '2',
    '--summary-out',
    summaryOut,
    '--score-out',
    scoreOut,
  ]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Only 1 of 4 shards produced a mutation report/);

  const summary = JSON.parse(fs.readFileSync(summaryOut, 'utf8'));
  assert.equal(summary.missingReportCount, 3);
  assert.equal(summary.isAcceptable, false);

  const summarize = runScript(['--summarize', summaryOut]);
  assert.equal(summarize.status, 0, summarize.stderr);
  assert.match(summarize.stdout, /Shards run: 1 \/ 4\./);
  assert.match(summarize.stdout, /Status: FAILED \(3 reports missing, more than the 2 allowed\)\./);
});

test('exactly --max-missing missing shards is still accepted', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-edge-'));
  const inputDir = path.join(tmpDir, 'artifacts', 'mutation');
  const summaryOut = path.join(tmpDir, 'artifacts', 'aggregate', 'summary.json');
  const scoreOut = path.join(tmpDir, 'artifacts', 'aggregate', 'mutation-score.json');

  createMutationReport(inputDir, 'mutation-report-a', ['Killed']);
  createMutationReport(inputDir, 'mutation-report-b', ['Survived']);

  const result = runScript([
    '--input',
    inputDir,
    '--expected-count',
    '4',
    '--max-missing',
    '2',
    '--summary-out',
    summaryOut,
    '--score-out',
    scoreOut,
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Aggregated 2\/4 shards\./);
});

test('fails by default when any expected report is missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-strict-'));
  const inputDir = path.join(tmpDir, 'artifacts', 'mutation');

  createMutationReport(inputDir, 'mutation-report-a', ['Killed']);

  const result = runScript([
    '--input',
    inputDir,
    '--expected-count',
    '2',
    '--summary-out',
    path.join(tmpDir, 'summary.json'),
    '--score-out',
    path.join(tmpDir, 'score.json'),
  ]);

  assert.notEqual(result.status, 0);
});

test('rejects --max-missing without --expected-count', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-stryker-noexp-'));
  const inputDir = path.join(tmpDir, 'artifacts', 'mutation');
  createMutationReport(inputDir, 'mutation-report-a', ['Killed']);

  const result = runScript([
    '--input',
    inputDir,
    '--max-missing',
    '2',
    '--summary-out',
    path.join(tmpDir, 'summary.json'),
    '--score-out',
    path.join(tmpDir, 'score.json'),
  ]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--max-missing requires --expected-count/);
});
