import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

const cases = [
  ['ci-verify.yml', 'ci-verify-'],
  ['e2e-playwright.yml', 'e2e-playwright-'],
  ['quality-portwing-fleet-soak.yml', 'portwing-fleet-soak-'],
] as const;

interface ConcurrencyDefinition {
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
}

function loadConcurrency(file: string) {
  const path = fileURLToPath(new URL(`../workflows/${file}`, import.meta.url));
  const workflow = yaml.parse(readFileSync(path, 'utf8')) as ConcurrencyDefinition;
  expect(workflow.concurrency?.group).toBeTruthy();
  return workflow.concurrency as { group: string; 'cancel-in-progress'?: boolean };
}

// Stand-in for GitHub's expression engine, enough for these group templates.
function resolveGroup(group: string, context: { workflow: string; ref: string }) {
  return group
    .replace('${{ github.workflow }}', context.workflow)
    .replace('${{ github.ref }}', context.ref);
}

describe.each(cases)('GHA-04 %s concurrency group', (file, prefix) => {
  test('keys on the full ref and keeps its workflow prefix', () => {
    const { group } = loadConcurrency(file);

    expect(group.startsWith(prefix)).toBe(true);
    expect(group).toContain('${{ github.ref }}');
    expect(group).not.toContain('head_ref');
    expect(group).not.toContain('ref_name');
  });

  test('still cancels obsolete runs of the same ref', () => {
    expect(loadConcurrency(file)['cancel-in-progress']).toBe(true);
  });

  test('same-named fork PR branches and trusted branch runs land in different groups', () => {
    const { group } = loadConcurrency(file);
    const context = { workflow: 'wf' };

    const forkOne = resolveGroup(group, { ...context, ref: 'refs/pull/101/merge' });
    const forkTwo = resolveGroup(group, { ...context, ref: 'refs/pull/102/merge' });
    const mainPush = resolveGroup(group, { ...context, ref: 'refs/heads/main' });
    const devPush = resolveGroup(group, { ...context, ref: 'refs/heads/dev/v1.9' });

    expect(new Set([forkOne, forkTwo, mainPush, devPush]).size).toBe(4);
    // Successive pushes to the same PR share a group, so the older run is canceled.
    expect(resolveGroup(group, { ...context, ref: 'refs/pull/101/merge' })).toBe(forkOne);
  });
});
