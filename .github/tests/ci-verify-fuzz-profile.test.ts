import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import yaml from 'yaml';

import { loadWorkflow } from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/ci-verify.yml', import.meta.url));
const runtimeFiltersPath = fileURLToPath(new URL('../filters/runtime.yml', import.meta.url));

function fuzzJob() {
  const job = loadWorkflow(workflowPath).jobs?.fuzz;
  if (!job) {
    throw new Error('Expected ci-verify.yml to define a fuzz job');
  }
  return job;
}

function fuzzStep(name: string) {
  const step = fuzzJob().steps?.find((candidate) => candidate.name === name);
  if (!step) {
    throw new Error(`Expected the fuzz job to have a step named '${name}'`);
  }
  return step;
}

test('fuzz runs on PRs that change app/** and fails open when the path filter fails', () => {
  const job = fuzzJob();

  expect(job.needs).toStrictEqual(['security-actions', 'changes']);
  expect(job.if).toContain(
    "github.event_name == 'pull_request' && (needs.changes.result != 'success' || needs.changes.outputs.app == 'true')",
  );
  // A skipped or failed `changes` must not take the unattended triggers down with it.
  expect(job.if).toContain('!cancelled()');
  expect(job.if).toContain("needs.security-actions.result == 'success'");
  for (const trigger of [
    "github.event_name == 'workflow_dispatch'",
    "github.event_name == 'schedule'",
    "github.event_name == 'push' && github.ref == 'refs/heads/main'",
  ]) {
    expect(job.if).toContain(trigger);
  }
});

test('the changes job publishes an app output backed by an app path filter', () => {
  const workflow = loadWorkflow(workflowPath) as unknown as {
    jobs: Record<string, { outputs?: Record<string, string> }>;
  };
  expect(workflow.jobs.changes.outputs?.app).toContain("steps.filter.outputs.app == 'true'");
  // A PR that edits the filter file runs every consumer, fuzz included.
  expect(workflow.jobs.changes.outputs?.app).toContain(
    "steps.filter-self.outputs.filter == 'true'",
  );

  const filters = yaml.parse(readFileSync(runtimeFiltersPath, 'utf8')) as Record<string, string[]>;
  expect(filters.app).toContain('app/**');
});

test('scheduled and dispatched runs use the deep profile, PRs and pushes the default', () => {
  const step = fuzzStep('Run fuzz tests');
  const numRuns = step.env?.FUZZ_NUM_RUNS ?? '';

  expect(numRuns).toContain("github.event_name == 'schedule'");
  expect(numRuns).toContain("github.event_name == 'workflow_dispatch'");
  expect(numRuns).not.toContain('pull_request');
  expect(numRuns).not.toContain("'push'");
  expect(numRuns).toMatch(/&& '10000' \|\| ''/);
  // The seed stays random so each deep run explores new inputs; it is logged instead.
  expect(step.env).not.toHaveProperty('FUZZ_SEED');
  expect(fuzzJob()['timeout-minutes']).toBeGreaterThanOrEqual(25);
});

test('issue filing stays schedule-only', () => {
  const step = fuzzStep('Notify via issue on unattended failure');
  expect(step.if).toBe(
    "steps.fuzz-status.outputs.failed == 'true' && github.event_name == 'schedule'",
  );
});

function runSummary(
  outcome: string,
  logContent: string | undefined,
): { summary: string; output: string; status: number | null } {
  const workdir = mkdtempSync(join(tmpdir(), 'ci-verify-fuzz-profile-'));
  try {
    mkdirSync(join(workdir, 'artifacts', 'fuzz'), { recursive: true });
    if (logContent !== undefined) {
      writeFileSync(join(workdir, 'artifacts', 'fuzz', 'fuzz-test.log'), logContent);
    }
    const summaryFile = join(workdir, 'summary.md');
    const outputFile = join(workdir, 'output.txt');
    writeFileSync(summaryFile, '');
    writeFileSync(outputFile, '');

    const result = spawnSync('bash', ['-c', fuzzStep('Summarize fuzz result').run ?? ''], {
      cwd: workdir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        FUZZ_OUTCOME: outcome,
        GITHUB_RUN_ID: '1',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_OUTPUT: outputFile,
      },
    });
    return {
      summary: readFileSync(summaryFile, 'utf8'),
      output: readFileSync(outputFile, 'utf8'),
      status: result.status,
    };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

test('a failed deep run puts the seed and an exact reproduce command in the summary', () => {
  const { summary, output, status } = runSummary(
    'failure',
    ' RUN  v4.1.12\nfuzz profile: numRuns=10000 seed=1234567\n ✗ something\n',
  );

  expect(status).toBe(0);
  expect(output).toContain('failed=true');
  expect(summary).toContain('AI_ACTION_REQUIRED');
  expect(summary).toContain('`fuzz profile: numRuns=10000 seed=1234567`');
  expect(summary).toContain(
    "`FUZZ_SEED=1234567 FUZZ_NUM_RUNS=10000 npx vitest run '.fuzz.test.ts'`",
  );
});

test('a failed default run reproduces with the seed alone', () => {
  const { summary } = runSummary('failure', 'fuzz profile: numRuns=default seed=-42\n');

  expect(summary).toContain("`FUZZ_SEED=-42 npx vitest run '.fuzz.test.ts'`");
  expect(summary).not.toContain('FUZZ_NUM_RUNS=');
});

test('a failure before vitest started says the profile was not logged', () => {
  for (const log of [undefined, 'npm error something broke\n']) {
    const { summary, status } = runSummary('failure', log);

    expect(status).toBe(0);
    expect(summary).toContain('Profile: not logged');
    expect(summary).not.toContain('Reproduce');
  }
});

test('a passing run records the profile without a reproduce command', () => {
  const { summary, output } = runSummary('success', 'fuzz profile: numRuns=default seed=7\n');

  expect(output).toContain('failed=false');
  expect(summary).toContain('Result: PASS');
  expect(summary).toContain('`fuzz profile: numRuns=default seed=7`');
  expect(summary).not.toContain('Reproduce');
});
