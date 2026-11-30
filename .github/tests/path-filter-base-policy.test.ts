import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import { commitAll, git, runScript, shallowCheckout, withRemote } from './git-fixture-utils';
import { loadWorkflow, type WorkflowJob, type WorkflowStep } from './workflow-test-utils';

const workflows = {
  'ci-verify.yml': fileURLToPath(new URL('../workflows/ci-verify.yml', import.meta.url)),
  'e2e-playwright.yml': fileURLToPath(new URL('../workflows/e2e-playwright.yml', import.meta.url)),
};

function changesJob(path: string): WorkflowJob & { outputs?: Record<string, string> } {
  const job = loadWorkflow(path).jobs?.changes as WorkflowJob & {
    outputs?: Record<string, string>;
  };
  expect(job).toBeDefined();
  return job;
}

function stepNamed(job: WorkflowJob, name: string): WorkflowStep {
  const step = job.steps?.find((candidate) => candidate.name === name);
  expect(step, `step "${name}"`).toBeDefined();
  return step as WorkflowStep;
}

describe.each(Object.entries(workflows))('GHA-02 %s classifier', (_name, path) => {
  test('reads the filter file from the PR base before filtering', () => {
    const job = changesJob(path);
    const names = job.steps?.map((step) => step.name) ?? [];
    const restore = names.indexOf('Restore path filter from the PR base');
    expect(restore).toBeGreaterThan(names.indexOf('Checkout'));
    expect(restore).toBeLessThan(names.indexOf('Filter paths'));

    const step = stepNamed(job, 'Restore path filter from the PR base');
    expect(step.if).toBe("github.event_name == 'pull_request'");
    expect(step.env?.BASE_SHA).toBe('${{ github.event.pull_request.base.sha }}');
    expect(step.run).toContain('git checkout "${BASE_SHA}" -- .github/filters/runtime.yml');
  });

  test('forces runtime true when the filter file itself changes', () => {
    const job = changesJob(path);
    const self = stepNamed(job, 'Detect path filter edits');
    expect(self.id).toBe('filter-self');
    expect(self.if).toBe("github.event_name == 'pull_request'");
    expect(self.uses).toMatch(/^dorny\/paths-filter@[0-9a-f]{40}$/);
    const inline = yaml.parse(String(self.with?.filters)) as Record<string, string[]>;
    expect(inline).toEqual({ filter: ['.github/filters/runtime.yml'] });

    expect(job.outputs?.runtime).toBe(
      "${{ steps.filter.outputs.runtime == 'true' || steps.filter-self.outputs.filter == 'true' }}",
    );
  });

  test('restoring the filter discards a PR edit that narrows it', () => {
    withRemote((fixture) => {
      const { seed } = fixture;
      const filterPath = '.github/filters/runtime.yml';
      const base = "web:\n  - 'apps/web/**'\n";
      git(seed, 'switch', '-c', 'dev/v1.9');
      mkdirSync(join(seed, '.github/filters'), { recursive: true });
      writeFileSync(join(seed, filterPath), base);
      const baseSha = commitAll(seed, 'base filter');
      git(seed, 'push', 'origin', 'dev/v1.9');
      git(seed, 'switch', '-c', 'pr');
      writeFileSync(join(seed, filterPath), "web:\n  - 'apps/nothing/**'\n");
      const headSha = commitAll(seed, 'narrow the filter');
      git(seed, 'push', 'origin', 'pr');
      const work = shallowCheckout(fixture, 'work', headSha);
      expect(readFileSync(join(work, filterPath), 'utf8')).toContain('nothing');

      const restore = stepNamed(changesJob(path), 'Restore path filter from the PR base');
      runScript(work, restore.run ?? 'exit 1', { BASE_SHA: baseSha });

      expect(readFileSync(join(work, filterPath), 'utf8')).toBe(base);
    });
  });
});

test('the site classifier output is forced true by a filter edit too', () => {
  const job = changesJob(workflows['ci-verify.yml']);
  expect(job.outputs?.web).toBe(
    "${{ steps.filter.outputs.web == 'true' || steps.filter-self.outputs.filter == 'true' }}",
  );
});
