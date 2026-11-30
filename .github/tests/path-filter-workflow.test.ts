import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import picomatch from 'picomatch';
import yaml from 'yaml';

import { loadWorkflow, type WorkflowStep } from './workflow-test-utils';

interface RuntimeFilterDefinition {
  runtime?: string[];
}

const securityGrypeWorkflowPath = fileURLToPath(
  new URL('../workflows/security-grype.yml', import.meta.url),
);
const grypeConfigPath = fileURLToPath(new URL('../../.grype.yaml', import.meta.url));

// dorny/paths-filter matches with picomatch-style globs and dot files enabled.
function matchesAny(patterns: string[], file: string): boolean {
  return patterns.some((pattern) => picomatch(pattern, { dot: true })(file));
}

const ciVerifyWorkflowPath = fileURLToPath(new URL('../workflows/ci-verify.yml', import.meta.url));
const e2ePlaywrightWorkflowPath = fileURLToPath(
  new URL('../workflows/e2e-playwright.yml', import.meta.url),
);
const runtimeFiltersPath = fileURLToPath(new URL('../filters/runtime.yml', import.meta.url));

function getPathFilterStep(path: string): WorkflowStep | undefined {
  const workflow = loadWorkflow(path);
  return Object.values(workflow.jobs ?? {})
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.uses?.startsWith('dorny/paths-filter@') && step.id === 'filter');
}

test('runtime path filters are shared by CI and Playwright workflows', () => {
  expect(getPathFilterStep(ciVerifyWorkflowPath)?.with?.filters).toBe(
    '.github/filters/runtime.yml',
  );
  expect(getPathFilterStep(e2ePlaywrightWorkflowPath)?.with?.filters).toBe(
    '.github/filters/runtime.yml',
  );
});

test('runtime path filter covers both CI workflow entrypoints symmetrically', () => {
  const filters = yaml.parse(readFileSync(runtimeFiltersPath, 'utf8')) as RuntimeFilterDefinition;

  expect(filters.runtime).toEqual(
    expect.arrayContaining([
      '.github/filters/runtime.yml',
      '.github/workflows/ci-verify.yml',
      '.github/workflows/e2e-playwright.yml',
    ]),
  );
});

test.each([
  '.dockerignore',
  'Dockerfile.dockerignore',
  'docker/openssl-3.5.9.vex.json',
  'docker/zlib-infback9.vex.json',
])('a PR that only changes %s runs the runtime-gated image checks', (file) => {
  const filters = yaml.parse(readFileSync(runtimeFiltersPath, 'utf8')) as RuntimeFilterDefinition;

  expect(matchesAny(filters.runtime ?? [], file)).toBe(true);
});

test('runtime filter covers every VEX document .grype.yaml loads', () => {
  const filters = yaml.parse(readFileSync(runtimeFiltersPath, 'utf8')) as RuntimeFilterDefinition;
  const config = yaml.parse(readFileSync(grypeConfigPath, 'utf8')) as {
    'vex-documents'?: string[];
  };

  expect(config['vex-documents']?.length).toBeGreaterThan(0);
  for (const document of config['vex-documents'] ?? []) {
    expect(matchesAny(filters.runtime ?? [], document), document).toBe(true);
  }
});

test('docs-only changes still skip the runtime gate', () => {
  const filters = yaml.parse(readFileSync(runtimeFiltersPath, 'utf8')) as RuntimeFilterDefinition;

  expect(matchesAny(filters.runtime ?? [], 'CHANGELOG.md')).toBe(false);
  expect(matchesAny(filters.runtime ?? [], 'docker/README.md')).toBe(false);
});

test.each([
  '.dockerignore',
  'Dockerfile.dockerignore',
  '.grype.yaml',
  'docker/openssl-3.5.9.vex.json',
])('the standalone Grype PR path list includes %s', (file) => {
  const workflow = loadWorkflow(securityGrypeWorkflowPath) as {
    on?: { pull_request?: { paths?: string[] } };
  };

  expect(matchesAny(workflow.on?.pull_request?.paths ?? [], file)).toBe(true);
});
