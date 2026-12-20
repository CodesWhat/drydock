import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import { expectedActionUse } from './github-action-pins';
import {
  getWorkflowStep as getWorkflowStepFrom,
  loadWorkflow as loadWorkflowFrom,
  type WorkflowStep,
} from './workflow-test-utils';

interface LefthookCommand {
  priority?: number;
  run?: string;
  timeout?: string;
}

interface LefthookDefinition {
  'pre-commit'?: {
    commands?: Record<string, LefthookCommand>;
  };
  'pre-push'?: {
    commands?: Record<string, LefthookCommand>;
  };
}

const workflowPath = fileURLToPath(new URL('../workflows/ci-verify.yml', import.meta.url));
const loadTestWorkflowPath = fileURLToPath(new URL('../workflows/load-test.yml', import.meta.url));
const lefthookPath = fileURLToPath(new URL('../../lefthook.yml', import.meta.url));
const processorPath = fileURLToPath(new URL('../../test/load-test.processor.cjs', import.meta.url));
const secretScanScriptPath = fileURLToPath(
  new URL('../../scripts/scan-secrets.sh', import.meta.url),
);
const gitleaksConfigPath = fileURLToPath(new URL('../../.gitleaks.toml', import.meta.url));
const gitleaksIgnorePath = fileURLToPath(new URL('../../.gitleaksignore', import.meta.url));
const workflowTestsCommand = 'npm run test:workflows';
const loadWorkflow = loadWorkflowFrom.bind(undefined, workflowPath);
const getWorkflowStep = getWorkflowStepFrom.bind(undefined, workflowPath);
const getLoadTestStep = getWorkflowStepFrom.bind(undefined, loadTestWorkflowPath);

function loadLefthook(): LefthookDefinition {
  return yaml.parse(readFileSync(lefthookPath, 'utf8')) as LefthookDefinition;
}

// CI-5: the old single test job is split into shard jobs plus the aggregating
// `test` job that keeps the required check name.
const testShardJobIds = ['test-repo', 'test-app', 'test-ui', 'test'];

function getTestJobStep(name: string): WorkflowStep | undefined {
  const workflow = loadWorkflow();
  for (const jobId of testShardJobIds) {
    const step = workflow.jobs?.[jobId]?.steps?.find((candidate) => candidate.name === name);
    if (step) return step;
  }
  return undefined;
}

test('UI coverage captures bounded resource evidence without changing the gate', () => {
  const step = getTestJobStep('Run ui tests');
  expect(step?.run).toContain('node ../scripts/ci-resource-sampler.mjs "$$"');
  expect(step?.run).toContain('trap');
  expect(step?.run).toContain('kill');
  expect(step?.run).toContain('wait');
  expect(step?.run).toContain('npm run test:unit -- --maxWorkers=1');
  expect(step?.env?.NODE_OPTIONS).toBe('--max-old-space-size=1536');
  expect(step?.['continue-on-error']).not.toBe(true);
});

test.each([0, 7])(
  'UI resource cleanup preserves test exit %i and stops its sampler',
  (exitCode) => {
    const bin = mkdtempSync(join(tmpdir(), 'dd-ci-shell-'));
    try {
      writeFileSync(
        join(bin, 'npm'),
        `#!/bin/sh\nprintf 'NPM_ARGS=%s\\n' "$*"\nsleep 0.25\nexit ${exitCode}\n`,
        { mode: 0o755 },
      );
      const command = getTestJobStep('Run ui tests')?.run ?? '';
      const result = spawnSync(
        'bash',
        [
          '-e',
          '-o',
          'pipefail',
          '-c',
          command.replace(
            'npm run test:unit',
            'printf "SAMPLER_PID=%s\\n" "$resource_sampler_pid"\nnpm run test:unit',
          ),
        ],
        {
          cwd: fileURLToPath(new URL('../../ui', import.meta.url)),
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      expect(result.status, result.stderr).toBe(exitCode);
      expect(result.stdout).toContain('NPM_ARGS=run test:unit -- --maxWorkers=1');
      expect(result.stdout).toContain('CI_RESOURCE ');
      const pid = Number(result.stdout.match(/SAMPLER_PID=(\d+)/)?.[1]);
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  },
);

test('required ci-verify jobs publish stable plain-text check names', () => {
  const workflow = loadWorkflow();

  expect(workflow.jobs?.lint?.name).toBe('Quality: Lint');
  expect(workflow.jobs?.test?.name).toBe('Quality: Test & Coverage');
  expect(workflow.jobs?.build?.name).toBe('Build');
  expect(workflow.jobs?.e2e?.name).toBe('E2E: Cucumber');
});

test('the retired "legacy-security-actions" bridge job and its plain check name stay removed', () => {
  const workflow = loadWorkflow();
  const source = readFileSync(workflowPath, 'utf8');

  // Ruleset 13077055 was narrowed to require the composite "Security: Actions
  // / Workflow Security" context directly, so the fail-closed bridge that
  // republished the old plain "Security: Actions" context is gone.
  expect(workflow.jobs?.['legacy-security-actions']).toBeUndefined();

  // No job may republish the retired plain "Security: Actions" context. The
  // security-actions caller's own name: field legitimately reads "Security:
  // Actions" too -- for a `uses:` job GitHub only ever consumes it as the
  // "<caller name> / <called job name>" composite prefix, never as a
  // standalone check -- so it's the one expected exception here.
  const otherJobsWithBareName = Object.entries(workflow.jobs ?? {}).filter(
    ([jobId, job]) => jobId !== 'security-actions' && job?.name === 'Security: Actions',
  );
  expect(otherJobsWithBareName).toStrictEqual([]);

  // Anchored to `name:` at (optionally indented) line-start with optional
  // quotes so this can't false-positive on an input key that merely ends in
  // "name:", e.g. `workflow-security-check-name: Security: Actions`.
  const bareNameLines = [...source.matchAll(/^[ \t]*name:\s*["']?Security: Actions["']?\s*$/gmu)];
  expect(bareNameLines).toHaveLength(1);
});

test('security-actions calls the reusable go-ci workflow-security gate', () => {
  const workflow = loadWorkflow();
  const job = workflow.jobs?.['security-actions'] as
    | { uses?: string; with?: Record<string, unknown>; name?: string }
    | undefined;

  expect(job?.name).toBe('Security: Actions');
  expect(job?.uses).toBe(
    'CodesWhat/.github/.github/workflows/go-ci.yml@684a6b931e7802f1985e2cb4f6ea0c95861988e3',
  );
  expect(job?.with?.['run-workflow-security']).toBe(true);
  expect(job?.with?.['workflow-security-egress-policy']).toBe('block');
  // zizmor-action v0.8.1 (pinned by go-ci.yml at 684a6b9) installs zizmor from PyPI
  // instead of pulling a ghcr image, so block mode allows GitHub and PyPI only.
  expect(job?.with?.['workflow-security-allowed-endpoints']).toBe(
    'github.com:443 pypi.org:443 files.pythonhosted.org:443',
  );
  // drydock is Go-less, so both Go jobs go-ci.yml gained must stay disabled.
  expect(job?.with?.['run-test']).toBe(false);
  expect(job?.with?.['run-lint']).toBe(false);

  const runFlags = Object.keys(job?.with ?? {}).filter(
    (key) =>
      key.startsWith('run-') && !['run-workflow-security', 'run-test', 'run-lint'].includes(key),
  );
  expect(runFlags).toStrictEqual([]);
});

test('script node tests are wired into local and CI gates', () => {
  expect(getTestJobStep('Checkout')).toMatchObject({
    with: {
      'fetch-depth': 0,
      'persist-credentials': false,
    },
  });
  expect(getTestJobStep('Run scripts tests')).toMatchObject({
    run: 'node --test scripts/*.test.mjs',
  });

  expect(loadLefthook()['pre-push']?.commands?.['scripts-test']).toMatchObject({
    run: 'node --test scripts/*.test.mjs',
  });
});

test('workflow tests are wired outside the app coverage suite', () => {
  expect(getTestJobStep('Install repository dependencies')).toMatchObject({
    with: {
      command: 'npm ci --ignore-scripts',
    },
  });

  expect(getTestJobStep('Run workflow tests')).toMatchObject({
    run: workflowTestsCommand,
  });

  expect(loadLefthook()['pre-push']?.commands?.['workflow-tests']).toMatchObject({
    run: workflowTestsCommand,
    priority: 8,
  });
});

test('the pre-commit coverage hook stays retired', () => {
  // CI-13: lefthook ran ./scripts/pre-commit-coverage.sh with no {staged_files}
  // argument, so its `for f in "$@"` loop always saw an empty list and the
  // hook was a silent no-op on every commit. Commit-time checks are meant to
  // stay cheap, so the command and the script are gone rather than wired up;
  // CI runs the full suite on every PR to main or dev/** and every push to main.
  expect(loadLefthook()['pre-commit']?.commands?.coverage).toBeUndefined();
});

test('demo mock contracts and production build are first-class CI gates', () => {
  expect(getTestJobStep('Install demo dependencies')).toMatchObject({
    with: {
      command: 'cd apps/demo && npm ci --ignore-scripts',
    },
  });
  expect(getTestJobStep('Run demo contract and security tests')).toMatchObject({
    run: 'npm test',
    'working-directory': 'apps/demo',
  });
  expect(getWorkflowStep('build', 'Build demo')).toMatchObject({
    run: 'npm run build',
    'working-directory': 'apps/demo',
  });
});

test('secret scanning gates full history and the tracked working tree', () => {
  const workflow = loadWorkflow();
  const job = workflow.jobs?.secrets;

  expect(job).toMatchObject({
    name: 'Security: Secrets',
    needs: ['security-actions'],
    'runs-on': 'ubuntu-24.04',
    'timeout-minutes': 10,
  });
  expect(getWorkflowStep('secrets', 'Checkout')).toMatchObject({
    with: {
      'fetch-depth': 0,
      'persist-credentials': false,
    },
  });
  expect(getWorkflowStep('secrets', 'Install Gitleaks')).toMatchObject({
    env: {
      GITLEAKS_VERSION: '8.30.1',
      GITLEAKS_LINUX_X64_SHA256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    },
  });
  // A stalled download must fail fast and retry. With --retry alone curl waits
  // forever on a hung transfer, so Secrets sat until the 15-minute job timeout
  // (twice on #1486, 2026-10-26).
  const installGitleaks = getWorkflowStep('secrets', 'Install Gitleaks');
  expect(installGitleaks?.['timeout-minutes']).toBe(5);
  expect(installGitleaks?.run).toMatch(/--connect-timeout \d+/);
  expect(installGitleaks?.run).toMatch(/--max-time \d+/);
  expect(installGitleaks?.run).toContain('--retry-all-errors');
  expect(getWorkflowStep('secrets', 'Scan secrets')?.run).toContain('scripts/scan-secrets.sh');

  const scanScript = readFileSync(secretScanScriptPath, 'utf8');
  expect(scanScript).toContain('gitleaks git');
  expect(scanScript).toContain('gitleaks dir');
  expect(scanScript).toContain('git -C "${repo_root}" ls-files -z');
  expect(scanScript).toContain('--redact');

  const gitleaksConfig = readFileSync(gitleaksConfigPath, 'utf8');
  expect(gitleaksConfig).toContain('useDefault = true');
  // A bare `paths =` allowlist would exempt a whole directory from every
  // rule unconditionally, which is the blanket exemption this job exists to
  // prevent. CI-16 adds one narrow exception for the webhooks doc's
  // documented placeholder credential, so a `paths` entry is only allowed
  // when it is paired with `condition = "and"` and a `regexes` match — path
  // alone is never enough to allowlist a finding.
  const allowlistBlocks = gitleaksConfig.split('[[allowlists]]').slice(1);
  for (const block of allowlistBlocks.filter((candidate) => candidate.includes('paths ='))) {
    expect(block).toContain('condition = "and"');
    expect(block).toContain('regexes =');
  }

  const baselineEntries = readFileSync(gitleaksIgnorePath, 'utf8')
    .trim()
    .split('\n')
    .filter((entry) => !entry.startsWith('#'));
  // CI-16 removed the line-pinned curl-auth-header fingerprints for
  // content/docs/ in favor of the pattern-based allowlist above, so the
  // historical baseline shrank from 446 to 399; the floor here just guards
  // against the file being emptied by accident.
  expect(baselineEntries.length).toBeGreaterThan(350);
  expect(baselineEntries.filter((entry) => entry.includes('Hub.mirrors.test.ts'))).toEqual([
    '93aad303a26cef7498a6fa38802f9e367e27df86:app/registries/providers/hub/Hub.mirrors.test.ts:generic-api-key:19',
  ]);
  expect(
    baselineEntries.every((entry) =>
      /^(?:[0-9a-f]{40}:)?[^:]+:(?:generic-api-key|private-key|curl-auth-header|telegram-bot-api-token):\d+$/u.test(
        entry,
      ),
    ),
  ).toBe(true);
});

test('a pull request cannot weaken the secrets gate that scans it', () => {
  const workflow = loadWorkflow();
  const steps = workflow.jobs?.secrets?.steps ?? [];

  const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
  const restoreIndex = steps.findIndex(
    (step) => step.name === 'Restore scanner policy from a protected ref',
  );
  const installGitleaksIndex = steps.findIndex((step) => step.name === 'Install Gitleaks');
  const scanIndex = steps.findIndex((step) => step.name === 'Scan secrets');

  // The restore must run after the checkout gives it something to restore
  // into, and strictly before anything that installs or invokes the scanner,
  // otherwise a PR-modified script or policy file could still be read.
  expect(checkoutIndex).toBeGreaterThanOrEqual(0);
  expect(restoreIndex).toBeGreaterThan(checkoutIndex);
  expect(installGitleaksIndex).toBeGreaterThan(restoreIndex);
  expect(scanIndex).toBeGreaterThan(restoreIndex);

  const restoreStep = getWorkflowStep('secrets', 'Restore scanner policy from a protected ref');
  expect(restoreStep).toMatchObject({
    if: "github.event_name == 'pull_request'",
    env: {
      BASE_REF: '${{ github.base_ref }}',
    },
  });

  // Only pull_request has a meaningful base_ref/head divergence -- push,
  // schedule, workflow_dispatch, and workflow_call all run trusted content
  // already, so gating any wider would be a no-op at best.
  expect(restoreStep?.if).not.toContain('push');
  expect(restoreStep?.if).not.toContain('schedule');
  expect(restoreStep?.if).not.toContain('workflow_dispatch');

  const run = restoreStep?.run ?? '';
  expect(run).toContain('set -euo pipefail');
  // Keep full history available for the subsequent scan. The real-Git
  // promotion tests cover selection of the protected source commit.
  expect(run).toContain('git fetch --no-tags origin "refs/heads/${BASE_REF}"');
  expect(run).toContain('policy_commit="$(git rev-parse FETCH_HEAD)"');
  expect(run).toContain(
    'git checkout "${policy_commit}" -- scripts/scan-secrets.sh .gitleaks.toml .gitleaksignore',
  );
});

test('the secrets git-history scan is scoped per event and only the sweep scans full history', () => {
  // The step used to run `gitleaks git --log-opts="--all"` with fetch-depth 0,
  // so any pushed branch carrying a flagged fixture failed Secrets on every
  // unrelated PR and push until that branch was deleted. pull_request scans
  // origin/<base>..HEAD, push scans before..sha, and schedule/dispatch keep
  // the full --all sweep.
  const scanStep = getWorkflowStep('secrets', 'Scan secrets');

  expect(scanStep).toMatchObject({
    env: {
      BASE_REF: '${{ github.base_ref }}',
      DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
      PUSH_BEFORE: '${{ github.event.before }}',
      PUSH_SHA: '${{ github.sha }}',
    },
  });

  const run = scanStep?.run ?? '';
  // SHAs and refs come through env, never inline expressions inside run:.
  expect(run).not.toContain('${{');
  expect(run).toContain('set -euo pipefail');
  // Default is the full sweep (schedule, workflow_dispatch, anything else).
  expect(run).toContain("log_opts='--all'");

  // pull_request: origin/<base> isn't a local ref after the fetch-depth: 0
  // checkout, so it is fetched before the range is used.
  expect(run).toContain('pull_request)');
  expect(run).toContain(
    'git fetch --no-tags origin "refs/heads/${BASE_REF}:refs/remotes/origin/${BASE_REF}"',
  );
  expect(run).toContain('log_opts="origin/${BASE_REF}..HEAD"');

  // push: before..sha, with a fallback for all-zero or unreachable before.
  expect(run).toContain('push)');
  expect(run).toContain('log_opts="${PUSH_BEFORE}..${PUSH_SHA}"');
  expect(run).toContain('[[ "${PUSH_BEFORE}" =~ ^0+$ ]]');
  expect(run).toContain('git cat-file -e "${PUSH_BEFORE}^{commit}"');
  expect(run).toContain('log_opts="${merge_base}..${PUSH_SHA}"');
  // The fallible merge-base is guarded inside the command substitution.
  expect(run).toContain('{ git merge-base "${PUSH_SHA}" "origin/${DEFAULT_BRANCH}" || true; }');

  expect(run).toContain('export SCAN_SECRETS_LOG_OPTS="${log_opts}"');
  expect(run).toContain('scripts/scan-secrets.sh');
});

test('scan-secrets.sh consumes SCAN_SECRETS_LOG_OPTS and defaults to full history', () => {
  const scanScript = readFileSync(secretScanScriptPath, 'utf8');

  // Local/manual runs (no SCAN_SECRETS_LOG_OPTS set) must keep scanning
  // complete history, matching the workflow's push/schedule behavior.
  expect(scanScript).toContain('log_opts="${SCAN_SECRETS_LOG_OPTS:---all}"');
  expect(scanScript).toContain('--log-opts="${log_opts}"');
});

test('ci-verify can dispatch the complete release-candidate matrix manually', () => {
  const workflow = loadWorkflow();

  expect(workflow.on).toHaveProperty('workflow_dispatch');
  expect(getWorkflowStep('changes', 'Filter paths')?.with?.base).toContain(
    "github.event_name == 'workflow_dispatch'",
  );

  for (const jobId of [
    'codeql',
    'fuzz',
    'web',
    'dast-zap-baseline',
    'e2e',
    'load-test-ci',
    'load-test-behavior',
  ]) {
    expect(workflow.jobs?.[jobId]?.if).toContain("github.event_name == 'workflow_dispatch'");
  }

  for (const jobId of [
    'security-actions',
    'changes',
    'lint',
    'test-repo',
    'test-app',
    'test-ui',
    'build',
  ]) {
    expect(workflow.jobs?.[jobId]?.if).toBeUndefined();
  }
  // The aggregating required check must run after a failed shard so it can
  // report failure itself; a skipped required check counts as passing.
  expect(workflow.jobs?.test?.if).toBe('always()');

  expect(workflow.jobs?.codeql?.needs).toStrictEqual(['security-actions']);
  expect(workflow.jobs?.fuzz?.needs).toStrictEqual(['security-actions', 'changes']);
  expect(workflow.jobs?.web?.needs).toStrictEqual(['changes']);
  expect(workflow.jobs?.['dast-zap-baseline']?.needs).toStrictEqual(['build']);
  expect(workflow.jobs?.e2e?.needs).toStrictEqual(['build', 'changes']);
  expect(workflow.jobs?.['load-test-ci']?.needs).toStrictEqual(['build']);
  expect(workflow.jobs?.['load-test-behavior']?.needs).toStrictEqual(['build']);
});

test('ci-verify keeps Cucumber browser-free and retries only dependency installation', () => {
  const workflow = loadWorkflow();
  // Worst-case bounded retries plus readiness leave enough time for the
  // suite and post-failure artifact handling.
  expect(workflow.jobs?.e2e?.['timeout-minutes']).toBe(40);
  expect(workflow.jobs?.e2e?.permissions).toStrictEqual({
    actions: 'read',
    contents: 'read',
  });

  // Cucumber owns API/WebSocket contracts. Browser behavior is covered by the
  // separately release-gated Playwright workflow.
  expect(workflow.env?.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD).toBeUndefined();

  // The load-test steps live in the reusable load-test.yml (jobs `ci` and
  // `behavior`), which ci-verify's load-test-* jobs call.
  const loadTestWorkflow = loadWorkflowFrom(loadTestWorkflowPath);
  for (const jobId of ['ci', 'behavior']) {
    expect(loadTestWorkflow.jobs?.[jobId]?.env?.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD).toBe('1');
    expect(getLoadTestStep(jobId, 'Install e2e dependencies')).toBeDefined();
  }

  expect(workflow.jobs?.e2e?.env).toStrictEqual({
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  });
  expect(getWorkflowStep('e2e', 'Cache Playwright browsers')).toBeUndefined();
  expect(getWorkflowStep('e2e', 'Verify Playwright image matches package')).toBeUndefined();
  expect(getWorkflowStep('e2e', 'Pull Playwright container')).toBeUndefined();
  expect(getWorkflowStep('e2e', 'Download QA image')).toMatchObject({
    uses: expectedActionUse('actions/download-artifact'),
    with: {
      name: 'qa-image-${{ github.run_id }}',
      path: 'artifacts/qa',
    },
  });
  expect(getWorkflowStep('e2e', 'Load QA image')?.run).toBe(
    'docker load < artifacts/qa/drydock-dev-image.tar.gz',
  );

  expect(getWorkflowStep('e2e', 'Start drydock')).toMatchObject({
    env: {
      DD_E2E_IMAGE: 'drydock:dev',
      DD_E2E_SKIP_BUILD: 'true',
    },
  });

  const install = getWorkflowStep('e2e', 'Install e2e dependencies');
  expect(install).toMatchObject({
    uses: expectedActionUse('nick-fields/retry'),
    with: {
      timeout_minutes: 3,
      max_attempts: 3,
    },
  });
  expect(install?.with?.command).toBe('cd e2e && npm ci --no-audit --no-fund');
  expect(install?.with?.command).not.toContain('npm run cucumber');
  expect(getWorkflowStep('e2e', 'Run Cucumber support tests')).toMatchObject({
    run: 'npm run test:support',
    'working-directory': 'e2e',
  });
  expect(getWorkflowStep('e2e', 'Setup test containers')).toMatchObject({
    with: {
      timeout_minutes: 6,
      max_attempts: 2,
    },
  });

  const cucumber = getWorkflowStep('e2e', 'Run Cucumber e2e tests');
  expect(cucumber?.['working-directory']).toBe('e2e');
  expect(cucumber?.env?.DD_PORT).toBe('${{ steps.drydock.outputs.dd_port }}');
  expect(cucumber?.run).toContain('npm run cucumber -- --tags "not @requires_gitlab"');
  expect(cucumber?.run).not.toContain('docker run');
  expect(cucumber?.run).not.toContain('npm ci');
  expect(cucumber?.run).not.toContain('--retry');
  expect(cucumber?.run).toContain('--format json:reports/cucumber.json');
  expect(cucumber?.run).toContain('--format junit:reports/cucumber.xml');
  expect(cucumber?.run).toContain('--format html:reports/cucumber.html');

  const diagnostics = getWorkflowStep('e2e', 'Collect Cucumber diagnostics');
  expect(diagnostics).toMatchObject({
    if: 'failure() || cancelled()',
    env: {
      DD_PASSWORD: 'doe',
      DD_USERNAME: 'john',
    },
  });
  expect(diagnostics?.run).toContain('--user "${DD_USERNAME}:${DD_PASSWORD}"');
  expect(diagnostics?.run?.match(/--max-time 10/g)).toHaveLength(2);
  expect(diagnostics?.run).not.toContain('Authorization: Basic');
  expect(getWorkflowStep('e2e', 'Upload Cucumber diagnostics')).toMatchObject({
    if: 'always()',
    uses: expectedActionUse('actions/upload-artifact'),
    with: {
      path: expect.stringContaining('e2e/reports'),
      'if-no-files-found': 'warn',
    },
  });
});

test('DAST auth steps mask derived basic auth credentials', () => {
  for (const [jobId, stepName] of [
    ['dast-zap-baseline', 'Create ZAP authenticated session'],
    ['dast-zap-baseline', 'Create Nuclei authenticated session'],
  ]) {
    const run = getWorkflowStep(jobId, stepName)?.run;

    expect(run).toContain('basic_auth="$(printf');
    expect(run).toMatch(/basic_auth=.*\n\s*echo "::add-mask::\$\{basic_auth\}"/u);
  }
});

test('load-test jobs keep their release-matrix triggers and call the reusable workflow', () => {
  const workflow = loadWorkflow();
  const releaseMatrixCondition =
    "github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/heads/release/')))";

  // The same triggers as before the steps moved into load-test.yml: dispatch,
  // or a push to main or release/**, and never a PR or the weekly schedule.
  expect(workflow.jobs?.['load-test-ci']).toMatchObject({
    name: 'Load Test: CI',
    if: releaseMatrixCondition,
    needs: ['build'],
    permissions: { contents: 'read' },
    uses: './.github/workflows/load-test.yml',
    with: { profile: 'ci' },
  });
  expect(workflow.jobs?.['load-test-behavior']).toMatchObject({
    name: 'Load Test: Behavior + Stress (Advisory)',
    if: releaseMatrixCondition,
    needs: ['build'],
    permissions: { contents: 'read' },
    uses: './.github/workflows/load-test.yml',
    with: { profile: 'behavior' },
  });

  // No ref: the workflow always checks out the commit that triggered CI Verify,
  // and load-test.yml no longer has a ref input to pass.
  const workflowCall = loadWorkflowFrom(loadTestWorkflowPath).on?.workflow_call as
    | { inputs?: object }
    | undefined;
  expect(Object.keys(workflowCall?.inputs ?? {})).toStrictEqual(['profile']);
  for (const jobId of ['load-test-ci', 'load-test-behavior']) {
    expect(Object.keys(workflow.jobs?.[jobId]?.with ?? {})).toStrictEqual(['profile']);
    expect(workflow.jobs?.[jobId]?.with).not.toHaveProperty('ref');
    expect(workflow.jobs?.[jobId]?.if).not.toContain('schedule');
    expect(workflow.jobs?.[jobId]?.if).not.toContain('pull_request');
  }
  expect(workflow.on).toHaveProperty('workflow_dispatch');
  expect(workflow.on?.push).toMatchObject({ branches: ['main'] });

  // The steps themselves moved to load-test.yml; none may linger here, or a
  // second copy of the thresholds would drift from the reusable one.
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    if (jobId.startsWith('load-test-')) {
      expect(job.steps, jobId).toBeUndefined();
    }
  }
});

test('load-test.yml runs load profiles in parallel jobs', () => {
  const loadTestWorkflow = loadWorkflowFrom(loadTestWorkflowPath);

  expect(loadTestWorkflow.jobs?.ci).toMatchObject({
    if: "${{ inputs.profile == 'ci' }}",
    'timeout-minutes': expect.any(Number),
  });
  expect(loadTestWorkflow.jobs?.behavior).toMatchObject({
    name: 'Behavior + Stress (Advisory)',
    if: "${{ inputs.profile == 'behavior' }}",
    'timeout-minutes': expect.any(Number),
  });

  for (const jobId of ['ci', 'behavior']) {
    expect(loadTestWorkflow.jobs?.[jobId]?.['timeout-minutes']).toBeLessThanOrEqual(30);
  }

  expect(getLoadTestStep('ci', 'Run Artillery behavior test')).toBeUndefined();
  expect(getLoadTestStep('ci', 'Run Artillery stress test (advisory)')).toBeUndefined();

  expect(getLoadTestStep('ci', 'Run Artillery load test')).toMatchObject({
    id: 'run-load-test-ci',
    env: {
      ARTILLERY_ENV: 'ci',
      DD_LOAD_TEST_ARTIFACT_DIR: 'artifacts/load-test/ci',
    },
  });
  expect(
    getLoadTestStep('ci', 'Regression check against committed baseline (ci, enforced)'),
  ).toMatchObject({
    env: {
      DD_LOAD_TEST_REGRESSION_ENFORCE: 'true',
      DD_LOAD_TEST_MAX_P95_INCREASE_PCT: '20',
    },
  });

  expect(getLoadTestStep('behavior', 'Run Artillery behavior test')).toMatchObject({
    id: 'run-load-test-behavior',
    env: {
      ARTILLERY_FILE: './test/test-behavior.yml',
      ARTILLERY_ENV: 'behavior',
      DD_LOAD_TEST_ARTIFACT_DIR: 'artifacts/load-test/behavior',
    },
  });

  expect(getLoadTestStep('behavior', 'Run Artillery stress test (advisory)')).toMatchObject({
    id: 'run-load-test-stress',
    'continue-on-error': true,
    env: {
      ARTILLERY_ENV: 'stress',
      DD_LOAD_TEST_ARTIFACT_DIR: 'artifacts/load-test/stress',
    },
  });

  expect(getLoadTestStep('behavior', 'Summarize load test metrics (stress)')?.run).toContain(
    'artifacts/load-test/stress',
  );

  const behaviorBaselineStep = getLoadTestStep(
    'behavior',
    'Resolve committed load test baseline (behavior)',
  );
  expect(behaviorBaselineStep).toMatchObject({
    id: 'load-test-baseline-behavior',
    if: "${{ always() && steps.run-load-test-behavior.conclusion == 'success' }}",
  });
  expect(behaviorBaselineStep?.run).toContain('test/load-test-baselines/behavior.json');

  expect(
    getLoadTestStep('behavior', 'Regression check against committed baseline (behavior, advisory)'),
  ).toMatchObject({
    if: "${{ always() && steps.run-load-test-behavior.conclusion == 'success' }}",
    env: {
      BASELINE_REPORT: '${{ steps.load-test-baseline-behavior.outputs.baseline_report }}',
      DD_LOAD_TEST_REGRESSION_ENFORCE: 'false',
    },
  });

  expect(getLoadTestStep('behavior', 'Correctness check (stress, advisory)')).toMatchObject({
    if: 'always()',
    env: {
      DD_LOAD_TEST_CORRECTNESS_ENFORCE: 'false',
      DD_LOAD_TEST_MAX_VUSERS_FAILED: '0',
    },
  });

  expect(getLoadTestStep('behavior', 'Upload load test artifact (stress)')).toMatchObject({
    uses: expectedActionUse('actions/upload-artifact'),
    with: {
      path: 'artifacts/load-test/stress/*.json',
      'if-no-files-found': 'warn',
    },
  });
});

test('load-test behavior profile has an advisory regression baseline', () => {
  const baseline = JSON.parse(
    readFileSync(new URL('../../test/load-test-baselines/behavior.json', import.meta.url), 'utf8'),
  ) as {
    aggregate?: {
      summaries?: Record<string, { p95?: number; p99?: number }>;
      rates?: Record<string, number>;
    };
  };

  expect(baseline.aggregate?.summaries?.['http.response_time']?.p95).toBeGreaterThan(0);
  expect(baseline.aggregate?.summaries?.['http.response_time']?.p99).toBeGreaterThan(0);
  expect(baseline.aggregate?.rates?.['http.request_rate']).toBeGreaterThan(0);
});

test('load-test processor only exports Artillery hooks used by scenarios', () => {
  const processorSource = readFileSync(processorPath, 'utf8');

  expect(processorSource).not.toContain('ensureContainerId');
});

test('the ui coverage step bounds memory and worker count so the runner cannot kill it', () => {
  // CI-17: three runs on 2026-09-07 (plus #1102) saw "Run ui tests" marked
  // `cancelled` after 2.5-6 min with no timeout hit and no concurrency
  // group -- the 7 GB runner most likely OOM'd under the vitest coverage
  // pass and GitHub reported the runner service's death as a cancel. An
  // explicit heap cap and worker cap keep worst-case memory well inside the
  // runner's budget so nobody can silently drop them later.
  const step = getTestJobStep('Run ui tests');

  expect(step?.env?.NODE_OPTIONS).toContain('--max-old-space-size=1536');
  expect(step?.run).toMatch(/(?:^|\s)--maxWorkers=1(?:\s|$)/);
});

test('build job checks base image pins before building, for the platforms it smoke-builds', () => {
  const workflow = loadWorkflow();
  const steps = workflow.jobs?.build?.steps ?? [];
  const guardIndex = steps.findIndex(
    (step) => step.name === 'Verify base image pins are multi-arch indexes',
  );
  const guard = steps[guardIndex];
  const smokeBuild = getWorkflowStep('build', 'Docker build (multi-arch smoke)');
  const smokePlatforms = /--platform ([^\s\\]+)/u.exec(String(smokeBuild?.with?.command))?.[1];

  expect(guardIndex).toBeGreaterThan(-1);
  expect(guardIndex).toBeLessThan(
    steps.findIndex((step) => step.name === 'Docker build (QA image + smoke test)'),
  );
  expect(guardIndex).toBeLessThan(
    steps.findIndex((step) => step.name === 'Docker build (multi-arch smoke)'),
  );
  // The smoke build cannot catch a per-platform manifest pin on its own: a
  // digest resolves the same for every --platform, so the arm64 stage builds
  // green on an amd64 rootfs (#1021). Both must cover the same platforms.
  expect(smokePlatforms).toBe('linux/amd64,linux/arm64');
  expect(guard?.with?.command).toBe(
    `scripts/check-dockerfile-base-indexes.sh Dockerfile ${smokePlatforms}`,
  );
});

test('the advisory ci-timing job cannot fail the run or gate a release', () => {
  const workflow = loadWorkflow();
  const job = workflow.jobs?.['ci-timing'] as Record<string, unknown> | undefined;
  expect(job?.['continue-on-error']).toBe(true);
  expect(job?.name).toBe('CI timing');

  for (const [jobId, other] of Object.entries(workflow.jobs ?? {})) {
    const needs = ([] as string[]).concat((other as { needs?: string | string[] }).needs ?? []);
    if (jobId !== 'ci-timing') {
      expect(needs, `${jobId} must not wait on ci-timing`).not.toContain('ci-timing');
    }
  }

  const releaseCut = readFileSync(
    fileURLToPath(new URL('../workflows/release-cut.yml', import.meta.url)),
    'utf8',
  );
  expect(releaseCut).not.toMatch(/ci-timing|CI timing/);
});

test('test suites are sharded and a final job keeps the required check name', () => {
  const workflow = loadWorkflow();

  expect(workflow.jobs?.test?.name).toBe('Quality: Test & Coverage');
  expect(workflow.jobs?.test?.needs).toStrictEqual(['test-repo', 'test-app', 'test-ui']);
  for (const jobId of ['test-repo', 'test-app', 'test-ui']) {
    expect(workflow.jobs?.[jobId]?.needs).toBeUndefined();
    expect(workflow.jobs?.[jobId]?.name).not.toBe('Quality: Test & Coverage');
  }

  // Shards run the full suites with coverage, so the
  // per-workspace 100% thresholds stay enforced where the tests execute.
  expect(getWorkflowStep('test-app', 'Run app tests')).toMatchObject({
    run: 'npm test',
    'working-directory': 'app',
  });
  expect(getWorkflowStep('test-ui', 'Run ui tests')?.run).toContain(
    'npm run test:unit -- --maxWorkers=1',
  );
  expect(getWorkflowStep('test-ui', 'Typecheck ui')).toMatchObject({
    run: 'npm run typecheck',
    'working-directory': 'ui',
  });

  // build gates on the aggregate, not on individual shards.
  expect(workflow.jobs?.build?.needs).toStrictEqual(['lint', 'test']);
});

test('coverage shards hand lcov and gap reports to the aggregating job', () => {
  for (const [jobId, workspace] of [
    ['test-app', 'app'],
    ['test-ui', 'ui'],
  ]) {
    const lcov = getWorkflowStep(jobId, 'Upload coverage report');
    expect(lcov?.if).toBe('always()');
    expect(lcov?.with).toMatchObject({
      name: `coverage-shard-${workspace}`,
      path: `${workspace}/coverage/lcov.info`,
    });

    const gaps = getWorkflowStep(jobId, 'Write coverage gap report');
    expect(gaps?.if).toBe('failure()');
    expect(gaps?.run).toContain(`--workspace ${workspace}`);
    expect(gaps?.run).toContain('|| true');
    expect(getWorkflowStep(jobId, 'Upload coverage gap report')?.with).toMatchObject({
      name: `coverage-gaps-${workspace}`,
      path: `.coverage-gaps.${workspace}.json`,
    });
    // Gap reports are dotfiles; upload-artifact skips hidden files by default.
    expect(getWorkflowStep(jobId, 'Upload coverage gap report')?.with).toMatchObject({
      'include-hidden-files': true,
    });
  }
});

test('the aggregating job uploads the merged gap report including hidden files', () => {
  expect(getWorkflowStep('test', 'Upload coverage gap report')?.with).toMatchObject({
    name: 'coverage-gaps',
    path: '.coverage-gaps.json',
    'include-hidden-files': true,
  });
});

test('the aggregating job merges shard coverage and fails closed on any shard result', () => {
  const merge = getWorkflowStep('test', 'Merge coverage gap reports');
  expect(merge?.if).toBe('always()');
  expect(merge?.run).toContain('scripts/merge-coverage-gaps.mjs');
  expect(merge?.run).toContain('.coverage-gaps.app.json');
  expect(merge?.run).toContain('.coverage-gaps.ui.json');

  const normalize = getWorkflowStep('test', 'Normalize coverage paths');
  expect(normalize?.run).toBe('node scripts/prepare-codecov-reports.mjs');
  expect(normalize?.if).toContain("needs.test-app.result == 'success'");
  expect(normalize?.if).toContain("needs.test-ui.result == 'success'");

  const gate = getWorkflowStep('test', 'Enforce shard results');
  expect(gate?.if).toBe('always()');
  for (const shard of ['test-repo', 'test-app', 'test-ui']) {
    expect(gate?.env).toHaveProperty(
      `RESULT_${shard.replace('-', '_').toUpperCase()}`,
      `\${{ needs.${shard}.result }}`,
    );
  }
  expect(gate?.run).toContain('success');
  expect(gate?.run).toContain('exit 1');

  // Codecov upload stays advisory.
  for (const name of ['Upload app coverage to Codecov', 'Upload ui coverage to Codecov']) {
    expect(getWorkflowStep('test', name)?.['continue-on-error']).toBe(true);
  }
});

test('web readiness probe outwaits the server-side live stats timeout', () => {
  const liveStatsSource = readFileSync(
    fileURLToPath(new URL('../../apps/web/src/lib/live-stats.ts', import.meta.url)),
    'utf8',
  );
  const statsTimeoutMs = Number(
    /LIVE_STATS_TIMEOUT_MS\s*=\s*(\d+)/.exec(liveStatsSource)?.[1] ?? Number.NaN,
  );
  const probe = getWorkflowStep('web', 'Start production site');
  const probeSeconds = Number(
    /curl --silent --fail --max-time (\d+)/.exec(probe?.run ?? '')?.[1] ?? Number.NaN,
  );

  expect(statsTimeoutMs).toBeGreaterThan(0);
  expect(probeSeconds * 1000).toBeGreaterThan(statsTimeoutMs);
});

test('CodeQL scans workflow sources separately from JavaScript custom queries', () => {
  const job = loadWorkflow().jobs?.codeql;
  expect(job?.strategy?.matrix?.language).toEqual(['javascript-typescript', 'actions']);
  const steps = job?.steps ?? [];
  const init = steps.find((step) => step.name === 'Initialize CodeQL');
  expect(init?.with?.['config-file']).toContain('codeql-actions.yml');
  expect(init?.with?.['config-file']).toContain('codeql-config.yml');
  const autobuild = steps.find((step) => step.name === 'Autobuild');
  expect(autobuild?.if).toBe("matrix.language != 'actions'");
  const config = yaml.parse(
    readFileSync(new URL('../codeql/codeql-actions.yml', import.meta.url), 'utf8'),
  );
  expect(config.queries).toEqual([{ uses: 'security-extended' }]);
});

test('Codecov records explicit comparisons and fresh app/UI report ownership', () => {
  const source = () => readFileSync(new URL('../../codecov.yml', import.meta.url), 'utf8');
  expect(source).not.toThrow();
  const config = yaml.parse(source());
  for (const kind of ['project', 'patch']) {
    expect(config.coverage.status[kind].default).toEqual({
      target: 'auto',
      threshold: 0,
      informational: false,
      if_not_found: 'success',
      if_ci_failed: 'error',
    });
  }
  expect(config.codecov.notify.after_n_builds).toBe(2);
  expect(config.codecov.require_ci_to_pass).toBe(true);
  expect(config.flags).toEqual({
    app: { paths: ['app/'], carryforward: false },
    ui: { paths: ['ui/'], carryforward: false },
  });
});

test('fleet soak covers helper edits and nested Go setup inputs', () => {
  const workflow = yaml.parse(
    readFileSync(new URL('../workflows/quality-portwing-fleet-soak.yml', import.meta.url), 'utf8'),
  );
  expect(workflow.on.pull_request.paths).toContain('scripts/lib/slow-consumer-reconnect.mjs');
  const steps = workflow.jobs['fleet-soak'].steps;
  const setupGo = steps.find((step: { uses?: string }) =>
    step.uses?.startsWith('actions/setup-go@'),
  );
  expect(setupGo.with['cache-dependency-path']?.trim().split(/\s+/)).toEqual([
    'portwing/go.mod',
    'portwing/go.sum',
  ]);
  const harden = steps.find((step: { name?: string }) => step.name === 'Harden Runner');
  expect(harden.with['egress-policy']).toBe('block');
  expect(harden.with['allowed-endpoints'].split(/\s+/)).toContain(
    'release-assets.githubusercontent.com:443',
  );
});

test('dependency review egress allows the deps.dev and Scorecard APIs', () => {
  const step = getWorkflowStep('dependency-review', 'Harden Runner');
  expect(step?.with?.['egress-policy']).toBe('block');
  const endpoints = String(step?.with?.['allowed-endpoints']).trim().split(/\s+/);
  expect(endpoints).toContain('api.deps.dev:443');
  expect(endpoints).toContain('api.securityscorecards.dev:443');
});
