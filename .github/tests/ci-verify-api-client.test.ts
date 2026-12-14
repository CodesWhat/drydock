import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import yaml from 'yaml';

import { expectedActionUse } from './github-action-pins';
import { loadWorkflow } from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/ci-verify.yml', import.meta.url));
const runtimeFiltersPath = fileURLToPath(new URL('../filters/runtime.yml', import.meta.url));
const packageJsonPath = fileURLToPath(new URL('../../package.json', import.meta.url));

function apiClientJob() {
  const job = loadWorkflow(workflowPath).jobs?.['api-client'];
  if (!job) {
    throw new Error('Expected ci-verify.yml to define an api-client job');
  }
  return job;
}

test('the API client job installs dependencies and runs the check script', () => {
  const job = apiClientJob();
  const steps = job.steps ?? [];

  expect(job.name).toBe('Quality: API client');
  expect(steps.at(-1)?.run).toBe('npm run api:client:check');

  const installs = steps
    .filter((step) => step.uses === expectedActionUse('nick-fields/retry'))
    .map((step) => step.with?.command);
  // The root install carries the pinned generator, the app install the compiler
  // and the dependencies the app build needs.
  expect(installs).toStrictEqual(['npm ci --ignore-scripts', 'cd app && npm ci']);
});

test('the API client job uses the pinned actions and the blocking egress policy', () => {
  const steps = apiClientJob().steps ?? [];

  expect(steps[0]?.uses).toMatch(/^step-security\/harden-runner@[0-9a-f]{40}$/);
  expect(steps[0]?.with?.['egress-policy']).toBe('block');
  expect(steps[0]?.with?.['disable-sudo']).toBe(true);

  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  expect(checkout?.uses).toBe(expectedActionUse('actions/checkout'));
  expect(checkout?.with?.['persist-credentials']).toBe(false);

  const setupNode = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  expect(setupNode?.uses).toBe(expectedActionUse('actions/setup-node'));

  for (const step of steps) {
    if (step.uses) {
      expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  }
});

test('the API client job runs on PRs that touch its inputs and fails open when the filter fails', () => {
  const job = apiClientJob();

  expect(job.needs).toStrictEqual(['changes']);
  expect(job.permissions).toStrictEqual({ contents: 'read' });
  expect(job.if).toContain('!cancelled()');
  expect(job.if).toContain("github.event_name != 'pull_request'");
  expect(job.if).toContain("needs.changes.result != 'success'");
  expect(job.if).toContain("needs.changes.outputs.api_client == 'true'");
});

test('the changes job publishes an api_client output backed by a filter covering the check inputs', () => {
  const workflow = loadWorkflow(workflowPath) as unknown as {
    jobs: Record<string, { outputs?: Record<string, string> }>;
  };
  expect(workflow.jobs.changes.outputs?.api_client).toContain(
    "steps.filter.outputs.api_client == 'true'",
  );
  expect(workflow.jobs.changes.outputs?.api_client).toContain(
    "steps.filter-self.outputs.filter == 'true'",
  );

  const filters = yaml.parse(readFileSync(runtimeFiltersPath, 'utf8')) as Record<string, string[]>;
  expect(filters.api_client).toStrictEqual(
    expect.arrayContaining([
      'app/**',
      'scripts/api-client-check.mjs',
      'scripts/api-client-sample/**',
      'package.json',
      'package-lock.json',
      '.github/workflows/ci-verify.yml',
    ]),
  );
});

test('the generator is pinned exactly and the script is exposed as api:client:check', () => {
  const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
    dependencies?: Record<string, string>;
  };

  expect(manifest.devDependencies['openapi-typescript']).toBe('7.13.0');
  expect(manifest.dependencies?.['openapi-typescript']).toBeUndefined();
  expect(manifest.scripts['api:client:check']).toBe('node scripts/api-client-check.mjs');
});
