import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import {
  commitAll,
  git,
  type RepositoryFixture,
  runScript,
  shallowCheckout,
  withRemote,
} from './git-fixture-utils';
import { loadWorkflow, type WorkflowJob, type WorkflowStep } from './workflow-test-utils';

const ciVerifyPath = fileURLToPath(new URL('../workflows/ci-verify.yml', import.meta.url));
const securityGrypePath = fileURLToPath(
  new URL('../workflows/security-grype.yml', import.meta.url),
);
const grypeConfigPath = fileURLToPath(new URL('../../.grype.yaml', import.meta.url));

function stepNamed(job: WorkflowJob | undefined, name: string): WorkflowStep {
  const step = job?.steps?.find((candidate) => candidate.name === name);
  expect(step, `step "${name}"`).toBeDefined();
  return step as WorkflowStep;
}

// R1-01: only fork PRs get restored policy. A same-repository PR is a maintainer's
// and must be able to land new VEX documents or ignore rules in its own PR.
const FORK_ONLY =
  "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository";

const codeqlRestore = () =>
  stepNamed(loadWorkflow(ciVerifyPath).jobs?.codeql, 'Restore CodeQL policy from the PR base');
const imageRestore = () =>
  stepNamed(
    loadWorkflow(ciVerifyPath).jobs?.['grype-image'],
    'Restore Grype policy from the PR base',
  );
const depsRestore = () =>
  stepNamed(
    loadWorkflow(securityGrypePath).jobs?.['grype-deps'],
    'Restore Grype policy from the PR base',
  );

function write(root: string, path: string, content: string) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function writePolicy(root: string, label: string, version = '1.9.0') {
  write(root, 'package.json', JSON.stringify({ version }));
  write(root, '.github/codeql/codeql-config.yml', `name: ${label}\n`);
  write(root, '.github/codeql/custom-queries/Query.ql', `// ${label}\n`);
  write(root, '.grype.yaml', `# ${label}\nvex-documents:\n  - docker/base.vex.json\n`);
  write(root, 'docker/base.vex.json', JSON.stringify({ label }));
}

/** main carries "base" policy; a PR branch rewrites it and adds policy files of its own. */
function prFixture(fixture: RepositoryFixture, baseRef = 'dev/v1.9') {
  const { seed } = fixture;
  writePolicy(seed, 'base');
  commitAll(seed, 'base policy');
  if (baseRef !== 'main') git(seed, 'switch', '-c', baseRef);
  git(seed, 'push', 'origin', baseRef);
  const baseSha = git(seed, 'rev-parse', 'HEAD');

  git(seed, 'switch', '-c', 'pr');
  writePolicy(seed, 'pr');
  write(seed, '.github/codeql/custom-queries/Extra.ql', '// pr only\n');
  write(seed, '.github/codeql/extra-config.yml', 'name: pr only\n');
  write(seed, 'docker/pr-only.vex.json', '{}');
  write(seed, 'app/feature.txt', 'pr feature\n');
  const headSha = commitAll(seed, 'pr changes');
  git(seed, 'push', 'origin', 'pr');
  return { baseSha, headSha, baseRef };
}

const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8');

describe('GHA-01 workflow wiring', () => {
  test('CodeQL restores policy only on pull_request, before init', () => {
    const job = loadWorkflow(ciVerifyPath).jobs?.codeql;
    const names = job?.steps?.map((step) => step.name) ?? [];
    expect(names.indexOf('Restore CodeQL policy from the PR base')).toBeGreaterThan(
      names.indexOf('Checkout'),
    );
    expect(names.indexOf('Restore CodeQL policy from the PR base')).toBeLessThan(
      names.indexOf('Initialize CodeQL'),
    );
    expect(codeqlRestore().if).toBe(FORK_ONLY);
    expect(codeqlRestore().env).toMatchObject({
      BASE_SHA: '${{ github.event.pull_request.base.sha }}',
      BASE_REF: '${{ github.base_ref }}',
    });
  });

  test('image Grype restores policy before scanning and still pins GRYPE_CONFIG', () => {
    const job = loadWorkflow(ciVerifyPath).jobs?.['grype-image'];
    const names = job?.steps?.map((step) => step.name) ?? [];
    expect(names.indexOf('Restore Grype policy from the PR base')).toBeLessThan(
      names.indexOf('Run Grype vulnerability scanner'),
    );
    expect(imageRestore().if).toBe(FORK_ONLY);
    expect(stepNamed(job, 'Run Grype vulnerability scanner').env?.GRYPE_CONFIG).toBe(
      '${{ github.workspace }}/.grype.yaml',
    );
  });

  test('dependency Grype restores policy and names its config explicitly', () => {
    const job = loadWorkflow(securityGrypePath).jobs?.['grype-deps'];
    const names = job?.steps?.map((step) => step.name) ?? [];
    expect(names.indexOf('Restore Grype policy from the PR base')).toBeLessThan(
      names.indexOf('Run Grype across the repository (npm lockfiles)'),
    );
    expect(depsRestore().if).toBe(FORK_ONLY);
    expect(
      stepNamed(job, 'Run Grype across the repository (npm lockfiles)').env?.GRYPE_CONFIG,
    ).toBe('${{ github.workspace }}/.grype.yaml');
  });

  test('R1-01: all three restores skip same-repository PRs so maintainers can land new policy', () => {
    for (const step of [codeqlRestore(), imageRestore(), depsRestore()]) {
      expect(step.if).toContain(
        'github.event.pull_request.head.repo.full_name != github.repository',
      );
      expect(step.if).not.toMatch(/\|\|/);
    }
  });

  test('every VEX document .grype.yaml references lives where the restore step covers it', () => {
    const config = yaml.parse(readFileSync(grypeConfigPath, 'utf8')) as {
      'vex-documents'?: string[];
    };
    const documents = config['vex-documents'] ?? [];
    expect(documents.length).toBeGreaterThan(0);
    for (const document of documents) {
      expect(document).toMatch(/^docker\/[^/]+\.vex\.json$/);
    }
  });
});

describe('GHA-01 CodeQL policy restore', () => {
  test('replaces the PR policy tree with the base commit and drops PR-only files', () => {
    withRemote((fixture) => {
      const { baseSha, headSha, baseRef } = prFixture(fixture);
      const work = shallowCheckout(fixture, 'work', headSha);
      expect(read(work, '.github/codeql/codeql-config.yml')).toContain('pr');

      runScript(work, codeqlRestore().run ?? 'exit 1', { BASE_SHA: baseSha, BASE_REF: baseRef });

      expect(read(work, '.github/codeql/codeql-config.yml')).toBe('name: base\n');
      expect(read(work, '.github/codeql/custom-queries/Query.ql')).toBe('// base\n');
      expect(existsSync(join(work, '.github/codeql/custom-queries/Extra.ql'))).toBe(false);
      expect(existsSync(join(work, '.github/codeql/extra-config.yml'))).toBe(false);
      // Analyzed source stays at the PR revision.
      expect(read(work, 'app/feature.txt')).toBe('pr feature\n');
    });
  });

  test('fails closed when the base commit cannot be fetched', () => {
    withRemote((fixture) => {
      const { headSha, baseRef } = prFixture(fixture);
      const work = shallowCheckout(fixture, 'work', headSha);

      expect(() =>
        runScript(work, codeqlRestore().run ?? 'exit 1', {
          BASE_SHA: '0'.repeat(40),
          BASE_REF: baseRef,
        }),
      ).toThrow();
      expect(read(work, '.github/codeql/codeql-config.yml')).toContain('pr');
    });
  });

  test('an exact dev-tree promotion into main keeps the reviewed dev policy', () => {
    withRemote((fixture) => {
      const { seed } = fixture;
      writePolicy(seed, 'main', '1.8.0');
      const mainSha = commitAll(seed, 'main policy');
      git(seed, 'push', 'origin', 'main');
      git(seed, 'switch', '-c', 'dev/v1.9');
      writePolicy(seed, 'dev', '1.9.0');
      const devSha = commitAll(seed, 'reviewed dev policy');
      git(seed, 'push', 'origin', 'dev/v1.9');
      const work = shallowCheckout(fixture, 'work', devSha);

      runScript(work, codeqlRestore().run ?? 'exit 1', { BASE_SHA: mainSha, BASE_REF: 'main' });

      expect(read(work, '.github/codeql/codeql-config.yml')).toBe('name: dev\n');
    });
  });

  test('a main PR that differs from dev cannot select dev policy', () => {
    withRemote((fixture) => {
      const { seed } = fixture;
      writePolicy(seed, 'main', '1.8.0');
      const mainSha = commitAll(seed, 'main policy');
      git(seed, 'push', 'origin', 'main');
      git(seed, 'switch', '-c', 'dev/v1.9');
      writePolicy(seed, 'dev', '1.9.0');
      commitAll(seed, 'reviewed dev policy');
      git(seed, 'push', 'origin', 'dev/v1.9');
      git(seed, 'switch', '-c', 'pr', mainSha);
      writePolicy(seed, 'pr', '1.9.0');
      const prSha = commitAll(seed, 'pr policy');
      git(seed, 'push', 'origin', 'pr');
      const work = shallowCheckout(fixture, 'work', prSha);

      runScript(work, codeqlRestore().run ?? 'exit 1', { BASE_SHA: mainSha, BASE_REF: 'main' });

      expect(read(work, '.github/codeql/codeql-config.yml')).toBe('name: main\n');
    });
  });
});

describe.each([
  ['image scan', imageRestore],
  ['dependency scan', depsRestore],
])('GHA-01 Grype %s policy restore', (_label, restoreStep) => {
  test('restores .grype.yaml and the base VEX documents, dropping PR-only VEX files', () => {
    withRemote((fixture) => {
      const { baseSha, headSha, baseRef } = prFixture(fixture);
      const work = shallowCheckout(fixture, 'work', headSha);
      expect(read(work, '.grype.yaml')).toContain('# pr');

      runScript(work, restoreStep().run ?? 'exit 1', { BASE_SHA: baseSha, BASE_REF: baseRef });

      expect(read(work, '.grype.yaml')).toContain('# base');
      expect(read(work, 'docker/base.vex.json')).toBe('{"label":"base"}');
      expect(existsSync(join(work, 'docker/pr-only.vex.json'))).toBe(false);
      expect(read(work, 'app/feature.txt')).toBe('pr feature\n');
    });
  });

  test('a base without VEX documents still restores its config', () => {
    withRemote((fixture) => {
      const { seed } = fixture;
      write(seed, 'package.json', JSON.stringify({ version: '1.8.0' }));
      write(seed, '.grype.yaml', '# base without vex\n');
      const baseSha = commitAll(seed, 'base');
      git(seed, 'switch', '-c', 'dev/v1.8');
      git(seed, 'push', 'origin', 'dev/v1.8');
      git(seed, 'switch', '-c', 'pr');
      write(seed, '.grype.yaml', '# pr\nvex-documents:\n  - docker/pr.vex.json\n');
      write(seed, 'docker/pr.vex.json', '{}');
      const headSha = commitAll(seed, 'pr');
      git(seed, 'push', 'origin', 'pr');
      const work = shallowCheckout(fixture, 'work', headSha);

      runScript(work, restoreStep().run ?? 'exit 1', { BASE_SHA: baseSha, BASE_REF: 'dev/v1.8' });

      expect(read(work, '.grype.yaml')).toBe('# base without vex\n');
      expect(existsSync(join(work, 'docker/pr.vex.json'))).toBe(false);
    });
  });
});
