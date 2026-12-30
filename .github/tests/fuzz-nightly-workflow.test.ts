import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

import { loadWorkflow } from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/fuzz-nightly.yml', import.meta.url));

function fuzzJob() {
  const job = loadWorkflow(workflowPath).jobs?.fuzz;
  if (!job) {
    throw new Error('Expected fuzz-nightly.yml to define a fuzz job');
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

test('runs daily at 03:17 UTC and on manual dispatch only', () => {
  const on = loadWorkflow(workflowPath).on ?? {};

  expect(on.schedule).toStrictEqual([{ cron: '17 3 * * *' }]);
  expect(on).toHaveProperty('workflow_dispatch');
  expect(Object.keys(on).sort()).toStrictEqual(['schedule', 'workflow_dispatch']);
});

test('uses 100000 runs per property inside a 90 minute budget', () => {
  const step = fuzzStep('Run webhook and compose fuzz tests');

  expect(step.env?.FUZZ_NUM_RUNS).toBe('100000');
  // The seed stays random so each night explores new inputs; it is logged instead.
  expect(step.env).not.toHaveProperty('FUZZ_SEED');
  expect(fuzzJob()['timeout-minutes']).toBe(90);
});

test('runs only the webhook, compose, dependency and password hash fuzz files', () => {
  const step = fuzzStep('Run webhook and compose fuzz tests');
  const run = step.run ?? '';

  expect(step['working-directory']).toBe('app');
  expect(run).toContain('api/webhooks/**/*.fuzz.test.ts');
  expect(run).toContain('triggers/providers/dockercompose/*.fuzz.test.ts');
  expect(run).toContain('dependencies/dependency-graph.fuzz.test.ts');
  expect(run).toContain('authentications/providers/basic/password-hash.fuzz.test.ts');
  // failglob makes a glob that stops matching fail the run instead of passing a literal.
  expect(run).toContain('shopt -s globstar failglob');
  // No bare '.fuzz.test.ts' filter: that would pull in every fuzz file in the repo.
  expect(run).not.toMatch(/vitest run[^\n]*'\.fuzz\.test\.ts'/);
});

test('token and job permissions are read-only', () => {
  const raw = readFileSync(workflowPath, 'utf8');
  const workflow = loadWorkflow(workflowPath) as unknown as {
    permissions?: Record<string, string>;
  };

  expect(workflow.permissions).toStrictEqual({ contents: 'read' });
  expect(fuzzJob().permissions).toStrictEqual({ contents: 'read' });
  expect(raw).not.toMatch(/:\s*write\b/);
});

test('a run overlapping the next night queue instead of being cancelled', () => {
  const workflow = loadWorkflow(workflowPath) as unknown as {
    concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  };

  expect(workflow.concurrency?.group).toBe('fuzz-nightly');
  expect(workflow.concurrency?.['cancel-in-progress']).toBe(false);
});

test('a failure prints the seed, uploads the log and fails the job', () => {
  expect(fuzzStep('Run webhook and compose fuzz tests')['continue-on-error']).toBe(true);
  expect(fuzzStep('Summarize fuzz result').run).toContain('FUZZ_SEED=');
  expect(fuzzStep('Upload fuzz log artifact').if).toBe('always()');
  expect(fuzzStep('Fail the job when fuzzing failed').if).toBe(
    "steps.fuzz-status.outputs.failed == 'true'",
  );
});
