import { execFileSync } from 'node:child_process';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getWorkflowStep, loadWorkflow } from './workflow-test-utils';

// Git hooks export GIT_DIR and friends. Drop them so the temp repos below stay isolated.
const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

const workflowPath = fileURLToPath(new URL('../workflows/main-is-released.yml', import.meta.url));

const GRACE_STEP_NAME = 'Detect a fresh untagged sync commit';
const HOUR = 3600;

function graceStep() {
  return getWorkflowStep(workflowPath, 'grace', GRACE_STEP_NAME);
}

test('the sync grace check runs before the reusable release check and gates it', () => {
  const workflow = loadWorkflow(workflowPath);
  const released = workflow.jobs?.released as
    | { needs?: string | string[]; if?: string; uses?: string; with?: Record<string, unknown> }
    | undefined;

  expect(released?.needs).toBe('grace');
  expect(released?.if).toBe("needs.grace.outputs.within-grace != 'true'");
  // The reusable workflow is still the thing that decides pass or fail.
  expect(released?.uses).toContain('CodesWhat/.github/.github/workflows/main-is-released.yml@');
  expect(released?.with?.['allow-prerelease']).toBe(true);
});

test('the grace job checks out main with tags and exposes its verdict', () => {
  const job = loadWorkflow(workflowPath).jobs?.grace;
  const checkout = job?.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));

  expect(checkout?.with?.ref).toBe('main');
  expect(checkout?.with?.['fetch-depth']).toBe(0);
  expect(graceStep()?.id).toBe('grace');
  expect(graceStep()?.env?.GRACE_HOURS).toBe('48');
});

describe('grace window verdict', () => {
  const script = graceStep()?.run ?? '';
  let repo: string;
  let outputFile: string;

  function git(args: string[], env: NodeJS.ProcessEnv = {}): string {
    return execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: { ...baseEnv, ...env },
    });
  }

  function commit(subject: string, ageSeconds: number): void {
    const when = `${Math.floor(Date.now() / 1000) - ageSeconds} +0000`;
    git(['commit', '--allow-empty', '-m', subject], {
      GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_DATE: when,
    });
  }

  function verdict(): string {
    execFileSync('bash', ['-c', script], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...baseEnv, GRACE_HOURS: '48', GITHUB_OUTPUT: outputFile },
    });
    return readFileSync(outputFile, 'utf8').trim();
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'main-is-released-'));
    outputFile = join(repo, '..', `${repo.split('/').pop()}.out`);
    git(['init', '--quiet', '--initial-branch=main']);
    git(['config', 'user.email', 'test@example.invalid']);
    git(['config', 'user.name', 'test']);
    git(['config', 'commit.gpgsign', 'false']);
    commit('chore(release): v1.8.0', 90 * 24 * HOUR);
    git(['tag', 'v1.8.0']);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outputFile, { force: true });
  });

  test('the step script is present', () => {
    expect(script).toContain('GITHUB_OUTPUT');
  });

  test('skips the check for an untagged sync commit made an hour ago', () => {
    commit('chore(release): sync v1.9.0-rc.2 to main (#1702)', HOUR);
    expect(verdict()).toBe('within-grace=true');
  });

  test('skips the check just inside the 48 hour window', () => {
    commit('chore(release): sync reviewed v1.9 maintenance changes', 47 * HOUR);
    expect(verdict()).toBe('within-grace=true');
  });

  test('still fails the check once an untagged sync commit is 48 hours old', () => {
    commit('chore(release): sync v1.9.0-rc.2 to main (#1702)', 48 * HOUR + 60);
    expect(verdict()).toBe('within-grace=false');
  });

  test('does not excuse a non-sync commit, however fresh', () => {
    commit('feat(ui): something that skipped dev', HOUR);
    expect(verdict()).toBe('within-grace=false');
  });

  test('does not excuse a chore(release) commit that is not a sync', () => {
    commit('chore(release): v1.9.0-rc.3', HOUR);
    expect(verdict()).toBe('within-grace=false');
  });

  test('runs the full check when the sync commit is already tagged', () => {
    commit('chore(release): sync v1.9.0-rc.2 to main (#1702)', HOUR);
    git(['tag', 'v1.9.0-rc.2']);
    expect(verdict()).toBe('within-grace=false');
  });

  test('treats a fresh merge commit from a dev branch as a sync', () => {
    git(['checkout', '--quiet', '-b', 'dev/v1.9']);
    commit('feat: dev work', 2 * HOUR);
    git(['checkout', '--quiet', 'main']);
    const when = `${Math.floor(Date.now() / 1000) - HOUR} +0000`;
    git(['merge', '--no-ff', '-m', "Merge branch 'dev/v1.9' into main", 'dev/v1.9'], {
      GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_DATE: when,
    });
    expect(verdict()).toBe('within-grace=true');
  });

  test('does not treat a stale merge commit as a sync', () => {
    git(['checkout', '--quiet', '-b', 'dev/v1.9']);
    commit('feat: dev work', 60 * HOUR);
    git(['checkout', '--quiet', 'main']);
    const when = `${Math.floor(Date.now() / 1000) - 50 * HOUR} +0000`;
    git(['merge', '--no-ff', '-m', "Merge branch 'dev/v1.9' into main", 'dev/v1.9'], {
      GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_DATE: when,
    });
    expect(verdict()).toBe('within-grace=false');
  });
});
