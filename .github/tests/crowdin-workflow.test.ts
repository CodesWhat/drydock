import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import { loadWorkflow, type WorkflowStep } from './workflow-test-utils';

interface CrowdinConfig {
  files?: Array<{
    source?: string;
    translation?: string;
    excluded_target_languages?: string[];
    languages_mapping?: {
      locale?: Record<string, string>;
    };
  }>;
}

const workflowPath = fileURLToPath(new URL('../workflows/i18n-crowdin.yml', import.meta.url));
const crowdinConfigPath = fileURLToPath(new URL('../../crowdin.yml', import.meta.url));
const crowdinActionRef = 'crowdin/github-action@8f01d54f70f1713ee3f09d82c2bbb2daeac28689';
const integrationBranchCheckoutStepName =
  'Check out the integration branch so l10n_crowdin forks from it';

function loadCrowdinWorkflowStep(): WorkflowStep {
  const workflow = loadWorkflow(workflowPath);
  const step = workflow.jobs?.sync?.steps?.find((step) =>
    step.uses?.startsWith('crowdin/github-action@'),
  );

  if (!step) {
    throw new Error('Expected i18n-crowdin.yml to include a Crowdin action step');
  }

  return step;
}

test('Crowdin action uses the current immutable release pin', () => {
  expect(loadCrowdinWorkflowStep().uses).toBe(crowdinActionRef);
});

test('Crowdin action runs as workspace owner and surfaces sync failures', () => {
  const step = loadCrowdinWorkflowStep();

  expect(step.with?.user).toBe('auto');
  expect(step['continue-on-error']).toBeUndefined();
});

test('Crowdin checks out the resolved integration branch before creating its branch', () => {
  const steps = loadWorkflow(workflowPath).jobs?.sync?.steps ?? [];
  const baseStepIndex = steps.findIndex((step) => step.id === 'base');
  const checkoutStepIndex = steps.findIndex(
    (step) => step.name === integrationBranchCheckoutStepName,
  );
  const crowdinStepIndex = steps.findIndex((step) =>
    step.uses?.startsWith('crowdin/github-action@'),
  );
  const checkoutStep = steps[checkoutStepIndex];

  expect(baseStepIndex).toBeGreaterThanOrEqual(0);
  expect(checkoutStepIndex).toBeGreaterThan(baseStepIndex);
  expect(crowdinStepIndex).toBeGreaterThan(checkoutStepIndex);
  expect(steps[crowdinStepIndex]?.with?.push_translations).toBe(false);
  expect(steps[crowdinStepIndex]?.with?.create_pull_request).toBe(false);
  expect(steps[crowdinStepIndex]?.env?.GITHUB_TOKEN).toBeUndefined();
  const publishStepIndex = steps.findIndex(
    (step) => step.name === 'Publish translations without rewriting branch history',
  );
  const appStepIndex = steps.findIndex((step) => step.id === 'app-token');
  expect(appStepIndex).toBeGreaterThan(crowdinStepIndex);
  expect(publishStepIndex).toBeGreaterThan(appStepIndex);
  expect(steps[publishStepIndex]?.env?.BASE_BRANCH).toBe('${{ steps.base.outputs.name }}');
  expect(steps[publishStepIndex]?.run).toContain('bash scripts/publish-crowdin.sh');

  expect(checkoutStep?.env?.BASE).toBe('${{ steps.base.outputs.name }}');
  expect(checkoutStep?.run).not.toContain('${{ steps.base.outputs.name }}');

  const fetchCommand = 'git fetch origin "refs/heads/${BASE}:refs/remotes/origin/${BASE}"';
  const checkoutCommand = 'git checkout -B "${BASE}" "refs/remotes/origin/${BASE}"';
  expect(checkoutStep?.run).toContain(fetchCommand);
  expect(checkoutStep?.run).toContain(checkoutCommand);
  expect(checkoutStep?.run?.indexOf(fetchCommand)).toBeLessThan(
    checkoutStep?.run?.indexOf(checkoutCommand) ?? -1,
  );
});

test('Crowdin workflow lets crowdin.yml own the target language list', () => {
  const step = loadCrowdinWorkflowStep();
  const config = yaml.parse(readFileSync(crowdinConfigPath, 'utf8')) as CrowdinConfig;
  const mappedLanguages = Object.keys(config.files?.[0]?.languages_mapping?.locale ?? {});

  expect(mappedLanguages).toContain('es-ES');
  expect(mappedLanguages).toContain('zh-TW');
  expect(step.with?.download_translations_args).toBeUndefined();
});

test('Crowdin does not manage the translated READMEs', () => {
  const workflow = loadWorkflow(workflowPath);
  const config = yaml.parse(readFileSync(crowdinConfigPath, 'utf8')) as CrowdinConfig;

  // The six translated READMEs are hand-authored in-repo and asserted phrase by
  // phrase by readme-translations.test.ts, including release-specific bullets
  // rewritten at every cut. Crowdin can only round-trip them, and the round
  // trip lost content twice: first to content_segmentation, which reassembled
  // the <details> release-history blocks out of order and spliced English into
  // the de and zh-CN output (#801/#804); then, once segmentation was turned
  // off, to the renumbering that flipping it caused. Every stored translation
  // was orphaned from its segment, so the export fell back to source text and
  // PR #919 reverted all six READMEs to English in one sync. Nobody translates
  // the README in Crowdin, so the mapping only ever produced a PR that undoes
  // the work. Re-adding it silently reintroduces both failures.
  expect(config.files?.map((file) => file.source)).not.toContain('/README.md');
  expect(config.files?.some((file) => file.translation?.includes('README'))).toBe(false);

  // The push trigger must not fire a sync for a file Crowdin no longer tracks.
  expect(workflow.on?.push?.paths).not.toContain('README.md');
  expect(workflow.on?.push?.paths).not.toContain('README.*.md');
  expect(workflow.on?.push?.paths).toContain('ui/src/locales/en/**');
});

// Real git subprocesses, which are slow under pre-push gate load.
describe('publish-crowdin.sh branch handling', { timeout: 30_000 }, () => {
  const publishScript = fileURLToPath(new URL('../../scripts/publish-crowdin.sh', import.meta.url));
  const gitEnv = {
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
  // Git hooks export GIT_DIR and friends; drop them so the fixtures use their own repos.
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  const tempDirs: string[] = [];

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      env: { ...baseEnv, ...gitEnv },
      encoding: 'utf8',
    }).trim();
  }

  function commitFile(cwd: string, file: string, content: string, message: string): void {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), content);
    git(cwd, 'add', '--', file);
    git(cwd, 'commit', '-q', '-m', message);
  }

  // A bare origin with dev/v1.9 and a working clone sitting on it, plus a fake
  // gh that reports an existing PR so the script stops after the push.
  function createFixture() {
    const root = mkdtempSync(path.join(tmpdir(), 'publish-crowdin-'));
    tempDirs.push(root);
    const origin = path.join(root, 'origin.git');
    const work = path.join(root, 'work');
    const bin = path.join(root, 'bin');
    git(root, 'init', '-q', '--bare', '-b', 'dev/v1.9', origin);
    git(root, 'clone', '-q', origin, work);
    git(work, 'checkout', '-q', '-b', 'dev/v1.9');
    commitFile(work, 'ui/src/locales/en/app.json', '{"a":"1"}\n', 'chore: seed');
    git(work, 'push', '-q', 'origin', 'dev/v1.9');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho 1\n');
    chmodSync(path.join(bin, 'gh'), 0o755);
    return { origin, work, bin };
  }

  // Stage a fresh Crowdin download on top of the current dev head, then run
  // the script the way the workflow does.
  function runPublish(fixture: ReturnType<typeof createFixture>) {
    mkdirSync(path.join(fixture.work, 'ui/src/locales/de'), { recursive: true });
    writeFileSync(path.join(fixture.work, 'ui/src/locales/de/app.json'), '{"a":"eins"}\n');
    return spawnSync('bash', [publishScript], {
      cwd: fixture.work,
      env: {
        ...baseEnv,
        ...gitEnv,
        PATH: `${fixture.bin}:${process.env.PATH}`,
        BASE_BRANCH: 'dev/v1.9',
        GH_REPO: 'CodesWhat/drydock',
      },
      encoding: 'utf8',
    });
  }

  function seedRemoteBranch(fixture: ReturnType<typeof createFixture>, withMainSync: boolean) {
    git(fixture.work, 'switch', '-q', '-c', 'seed-l10n');
    commitFile(
      fixture.work,
      'ui/src/locales/fr/app.json',
      '{"a":"un"}\n',
      'chore(i18n): sync translations from Crowdin',
    );
    if (withMainSync) {
      commitFile(
        fixture.work,
        'package.json',
        '{"v":"main"}\n',
        'chore(release): sync v1.9.0-rc.2 to main (#1)',
      );
    }
    git(fixture.work, 'push', '-q', 'origin', 'HEAD:refs/heads/l10n_crowdin');
    git(fixture.work, 'switch', '-q', 'dev/v1.9');
    git(fixture.work, 'branch', '-q', '-D', 'seed-l10n');
    return git(fixture.origin, 'rev-parse', 'l10n_crowdin');
  }

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('creates l10n_crowdin from the download when the remote branch is missing', () => {
    const fixture = createFixture();
    const result = runPublish(fixture);

    expect(result.status, result.stderr).toBe(0);
    expect(git(fixture.origin, 'log', '-1', '--format=%s', 'l10n_crowdin')).toBe(
      'chore(i18n): sync translations from Crowdin',
    );
  });

  test('merges the integration head into a remote branch that only holds i18n commits', () => {
    const fixture = createFixture();
    const seeded = seedRemoteBranch(fixture, false);
    commitFile(fixture.work, 'docs/note.md', 'newer dev work\n', 'docs: advance dev');
    git(fixture.work, 'push', '-q', 'origin', 'dev/v1.9');

    const result = runPublish(fixture);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('rebuilding');
    // History was merged forward, not replaced.
    expect(() =>
      git(fixture.origin, 'merge-base', '--is-ancestor', seeded, 'l10n_crowdin'),
    ).not.toThrow();
  });

  test('rebuilds l10n_crowdin from the download when it carries main sync squashes', () => {
    const fixture = createFixture();
    const stale = seedRemoteBranch(fixture, true);
    // The same path changed on both sides, which made the old merge conflict.
    commitFile(fixture.work, 'package.json', '{"v":"dev"}\n', 'chore: bump dev');
    git(fixture.work, 'push', '-q', 'origin', 'dev/v1.9');
    const devHead = git(fixture.work, 'rev-parse', 'HEAD');

    const result = runPublish(fixture);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('rebuilding');
    expect(git(fixture.origin, 'rev-parse', 'l10n_crowdin')).not.toBe(stale);
    expect(git(fixture.origin, 'rev-parse', 'l10n_crowdin~1')).toBe(devHead);
    expect(git(fixture.origin, 'log', '-1', '--format=%s', 'l10n_crowdin')).toBe(
      'chore(i18n): sync translations from Crowdin',
    );
    expect(git(fixture.origin, 'show', 'l10n_crowdin:package.json')).toBe('{"v":"dev"}');
  });

  test('replaces the branch only under a lease on the head it inspected', () => {
    const script = readFileSync(publishScript, 'utf8');

    expect(script).toContain('--force-with-lease=l10n_crowdin:${remote_head}');
    expect(script).not.toMatch(/git push (--force|-f)\b/);
  });
});
