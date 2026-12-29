import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import { loadWorkflow, type WorkflowDefinition } from './workflow-test-utils';

const workflowsDir = fileURLToPath(new URL('../workflows', import.meta.url));
const hardenRunnerRef = 'step-security/harden-runner@aebdcf6156ab6691adf63218240e476564a1ed4c';
const hardenRunnerVersion = 'v2.23.0';

type EgressPolicy = 'audit' | 'block';

// Stage 1 of the audit->block migration (.planning/roadmap/h2-harden-runner-block-plan.md
// §2). Any job not listed here defaults to 'audit'. This map is the migration
// checklist — each stage's PR adds exactly the jobs it flips to 'block'.
const expectedPolicy: Record<string, EgressPolicy> = {
  'ci-verify.yml/changes': 'block',
  'ci-verify.yml/dependency-review': 'block',
  'ci-verify.yml/codeql': 'block',
  'ci-verify.yml/secrets': 'block',
  'ci-verify.yml/fuzz': 'block',
  'ci-verify.yml/lint': 'block',
  'ci-verify.yml/test': 'block',
  'ci-verify.yml/test-repo': 'block',
  'ci-verify.yml/test-app': 'block',
  'ci-verify.yml/test-ui': 'block',
  'ci-verify.yml/api-client': 'block',
  'ci-verify.yml/build': 'block',
  'ci-verify.yml/web': 'block',
  'ci-verify.yml/grype-image': 'block',
  'ci-verify.yml/ci-timing': 'block',
  'closing-keywords-guard.yml/closing-keywords': 'block',
  'fuzz-nightly.yml/fuzz': 'block',
  'load-test.yml/ci': 'block',
  'load-test.yml/behavior': 'block',
  'load-test-dev.yml/resolve': 'block',
  'load-test-dev.yml/dispatch': 'block',
  // Required-context rename mirrors. They run one `test` against a `needs`
  // result and touch no network at all, so they start at 'block' rather than
  // joining the audit->block migration. Deleted with the rest of that block
  // when the rename collapses.
  'e2e-playwright.yml/changes': 'block',
  'main-is-released.yml/grace': 'block',
  'quality-mutation-monthly.yml/stryker': 'block',
  'quality-mutation-monthly.yml/stryker-targeted': 'block',
  'quality-mutation-monthly.yml/aggregate': 'block',
  'quality-portwing-fleet-soak.yml/fleet-soak': 'block',
  'security-grype.yml/grype-deps': 'block',
  'security-grype.yml/grype-image': 'block',
};

function loadWorkflowFiles(): Array<{
  file: string;
  source: string;
  workflow: WorkflowDefinition;
}> {
  return readdirSync(workflowsDir)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .sort()
    .map((file) => {
      const source = readFileSync(join(workflowsDir, file), 'utf8');
      return {
        file,
        source,
        workflow: yaml.parse(source) as WorkflowDefinition,
      };
    });
}

test('GitHub-hosted workflow jobs start with current pinned Harden Runner', () => {
  const violations: string[] = [];

  for (const { file, workflow } of loadWorkflowFiles()) {
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (!job['runs-on'] || !job.steps?.length) {
        // Reusable-workflow calls (e.g. ci-verify.yml's security-actions, via
        // go-ci.yml) have no local steps to inspect — their harden-runner
        // policy is asserted where the call sets workflow-security-* inputs.
        continue;
      }

      const key = `${file}/${jobId}`;
      const policy = expectedPolicy[key] ?? 'audit';

      const firstStep = job.steps[0];
      if (firstStep.uses !== hardenRunnerRef) {
        violations.push(key);
        continue;
      }

      if (firstStep.with?.['egress-policy'] !== policy) {
        violations.push(`${key} expected egress-policy '${policy}'`);
      }
    }
  }

  expect(violations).toStrictEqual([]);
});

test('Every expectedPolicy key maps to a real local job', () => {
  const knownKeys = new Set<string>();
  for (const { file, workflow } of loadWorkflowFiles()) {
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (!job['runs-on'] || !job.steps?.length) {
        continue;
      }
      knownKeys.add(`${file}/${jobId}`);
    }
  }

  const staleKeys = Object.keys(expectedPolicy).filter((key) => !knownKeys.has(key));
  expect(staleKeys).toStrictEqual([]);
});

test('Block-mode jobs carry a non-empty allowed-endpoints list and disable-sudo', () => {
  const violations: string[] = [];

  for (const { file, workflow } of loadWorkflowFiles()) {
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (!job['runs-on'] || !job.steps?.length) {
        continue;
      }

      const key = `${file}/${jobId}`;
      if ((expectedPolicy[key] ?? 'audit') !== 'block') {
        continue;
      }

      const firstStep = job.steps[0];
      const allowedEndpoints = firstStep.with?.['allowed-endpoints'];
      if (typeof allowedEndpoints !== 'string' || allowedEndpoints.trim() === '') {
        violations.push(key);
      }
      if (firstStep.with?.['disable-sudo'] !== true) {
        violations.push(`${key} missing disable-sudo: true`);
      }
    }
  }

  expect(violations).toStrictEqual([]);
});

test('Block-mode allowed-endpoints entries are host:443 (optionally wildcard-subdomain)', () => {
  const endpointPattern = /^(\*\.)?[A-Za-z0-9.-]+:443$/;
  const violations: string[] = [];

  for (const { file, workflow } of loadWorkflowFiles()) {
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (!job['runs-on'] || !job.steps?.length) {
        continue;
      }

      const key = `${file}/${jobId}`;
      if ((expectedPolicy[key] ?? 'audit') !== 'block') {
        continue;
      }

      const firstStep = job.steps[0];
      const allowedEndpoints = firstStep.with?.['allowed-endpoints'];
      if (typeof allowedEndpoints !== 'string') {
        continue;
      }

      // Folded `>` block scalars join their source lines with spaces (not
      // newlines) once parsed, so split on any whitespace run rather than '\n'.
      const entries = allowedEndpoints
        .split(/\s+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');

      for (const entry of entries) {
        if (!endpointPattern.test(entry)) {
          violations.push(`${key}: ${entry}`);
        }
      }
    }
  }

  expect(violations).toStrictEqual([]);
});

test('Harden Runner comments match the pinned release version', () => {
  const stalePins = loadWorkflowFiles()
    .flatMap(({ file, source }) =>
      source
        .split('\n')
        .map((line, index) => ({ file, line, lineNumber: index + 1 }))
        .filter(({ line }) => line.includes('step-security/harden-runner@')),
    )
    .filter(({ line }) => !line.includes(`# ${hardenRunnerVersion}`))
    .map(({ file, lineNumber }) => `${basename(file)}:${lineNumber}`);

  expect(stalePins).toStrictEqual([]);
});

// Both load-test profiles build the same image and start the same compose stack.
// dl-cdn.alpinelinux.org is only reached when an apk layer misses the cache, the
// S3 host only when Docker Hub serves a blob from it instead of CloudFront, and
// nodejs.org only for node-gyp headers or a toolcache miss. hub.docker.com and
// registry-1 are also what the app under test queries for the watched nginx and
// redis containers; those lookup errors are caught, so a run can stay green
// without them.
const loadTestEndpoints = [
  '*.actions.githubusercontent.com:443',
  'auth.docker.io:443',
  'dl-cdn.alpinelinux.org:443',
  'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com:443',
  'github.com:443',
  'hub.docker.com:443',
  'nodejs.org:443',
  'production.cloudfront.docker.com:443',
  'registry-1.docker.io:443',
  'registry.npmjs.org:443',
];

// Exact sorted allowlists for jobs where a green run doesn't prove the list.
// Keys without a workflow file are ci-verify.yml jobs.
const pinnedEndpoints: Record<string, string[]> = {
  // continue-on-error, and scripts/ci-timing-summary.mjs catches its own errors,
  // so a missing or extra destination never turns CI red.
  'ci-timing': ['*.actions.githubusercontent.com:443', 'api.github.com:443', 'github.com:443'],
  // uploads.github.com is only reached on workflow_dispatch runs, and
  // release-assets only on a CodeQL toolcache miss, so one green run can pass
  // with either of them missing.
  codeql: [
    '*.actions.githubusercontent.com:443',
    'api.github.com:443',
    'github.com:443',
    'release-assets.githubusercontent.com:443',
    'uploads.github.com:443',
  ],
  // dl-cdn.alpinelinux.org is only reached when an apk layer misses the cache,
  // the S3 host only when Docker Hub serves a blob from it instead of CloudFront,
  // and nodejs.org only when the runner toolcache has no Node 24, so one green
  // run can pass with any of them missing.
  build: [
    '*.actions.githubusercontent.com:443',
    'auth.docker.io:443',
    'dl-cdn.alpinelinux.org:443',
    'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com:443',
    'github.com:443',
    'nodejs.org:443',
    'production.cloudfront.docker.com:443',
    'registry-1.docker.io:443',
    'registry.npmjs.org:443',
  ],
  // Qlty downloads its plugins and their runtimes on every run, and
  // files.pythonhosted.org and proxy.golang.org were missing from the connection
  // log of some green runs. The Qlty CLI install verifies its attestation with
  // gh, which needs tmaproduction.blob.core.windows.net and the two TUF hosts.
  lint: [
    '*.actions.githubusercontent.com:443',
    'api.github.com:443',
    'api.osv.dev:443',
    'dl.google.com:443',
    'files.pythonhosted.org:443',
    'github-proxy.qlty.sh:443',
    'github.com:443',
    'go.dev:443',
    'nodejs.org:443',
    'proxy.golang.org:443',
    'pypi.org:443',
    'qlty-releases.s3.amazonaws.com:443',
    'radarlint-releases.s3.amazonaws.com:443',
    'registry.npmjs.org:443',
    'release-assets.githubusercontent.com:443',
    'storage.googleapis.com:443',
    'sum.golang.org:443',
    'tmaproduction.blob.core.windows.net:443',
    'tuf-repo-cdn.sigstore.dev:443',
    'tuf-repo.github.com:443',
  ],
  'load-test.yml/ci': loadTestEndpoints,
  'load-test.yml/behavior': loadTestEndpoints,
  // Only runs on pull requests into main, so a green run on a dev PR proves
  // nothing about this list.
  'closing-keywords-guard.yml/closing-keywords': [
    '*.actions.githubusercontent.com:443',
    'github.com:443',
  ],
  // load-test-dev runs weekly and from main, so a green PR never exercises it.
  'load-test-dev.yml/resolve': ['*.actions.githubusercontent.com:443', 'github.com:443'],
  // Same weekly, main-only schedule as the resolve job.
  'load-test-dev.yml/dispatch': ['*.actions.githubusercontent.com:443', 'api.github.com:443'],
  // dl-cdn.alpinelinux.org is only reached when an apk layer misses the cache,
  // and the S3 host only when Docker Hub serves a blob from it instead of
  // CloudFront, so one green run can pass with either of them missing.
  'security-grype.yml/grype-image': [
    '*.actions.githubusercontent.com:443',
    'api.github.com:443',
    'auth.docker.io:443',
    'dl-cdn.alpinelinux.org:443',
    'docker-images-prod.s3.dualstack.us-east-1.amazonaws.com:443',
    'get.anchore.io:443',
    'github.com:443',
    'grype.anchore.io:443',
    'objects.githubusercontent.com:443',
    'production.cloudfront.docker.com:443',
    'raw.githubusercontent.com:443',
    'registry-1.docker.io:443',
    'registry.npmjs.org:443',
    'release-assets.githubusercontent.com:443',
  ],
};

function jobSteps(key: string) {
  const [file, jobId] = key.includes('/') ? key.split('/') : ['ci-verify.yml', key];
  const match = loadWorkflowFiles().find((entry) => entry.file === file);
  return match?.workflow.jobs?.[jobId]?.steps ?? [];
}

test.each(Object.entries(pinnedEndpoints))(
  '%s allows only its observed destinations',
  (key, expected) => {
    const hardenRunner = jobSteps(key).find((step) => step.name === 'Harden Runner');

    const allowedEndpoints = String(hardenRunner?.with?.['allowed-endpoints'] ?? '')
      .split(/\s+/)
      .filter((entry) => entry !== '')
      .sort();

    expect(allowedEndpoints).toStrictEqual(expected);
  },
);

test('CI timing keeps gh telemetry off', () => {
  const publish = jobSteps('ci-timing').find((step) => step.name === 'Publish timing summary');

  expect(publish?.env?.GH_TELEMETRY).toBe('false');
});

// gh samples telemetry to cafe.github.com, which the dispatch job doesn't allow.
test('the load-test-dev dispatch step keeps gh telemetry off', () => {
  const dispatch = jobSteps('load-test-dev.yml/dispatch').find(
    (step) => step.name === 'Dispatch the CI and behavior profiles on the resolved ref',
  );

  expect(dispatch?.env?.GH_TELEMETRY).toBe('false');
});

// Neither host is in the lint allowlist: Qlty posts usage events to
// cdp.customer.io and gh samples telemetry to cafe.github.com.
test('the lint job keeps Qlty and gh telemetry off', () => {
  const lint = loadWorkflow(join(workflowsDir, 'ci-verify.yml')).jobs?.lint;

  expect(lint?.env).toMatchObject({ QLTY_TELEMETRY: 'off', GH_TELEMETRY: 'false' });
});

// Without this, checkov fetches doc links from api0.prismacloud.io on every run.
test('checkov skips its Prisma Cloud download', () => {
  const config = readFileSync(new URL('../../.checkov.yaml', import.meta.url), 'utf8');

  expect(yaml.parse(config)).toStrictEqual({ 'skip-download': true });
});

// Artillery posts usage events to us.i.posthog.com unless this variable is set.
// The block-mode load-test jobs don't allow that host.
test('every step that starts Artillery keeps its telemetry off', () => {
  // test:support includes e2e/tests/artillery-startup.test.js.
  const startsArtillery = /run-load-test\.sh|npm run (test:support|load:)|artillery run/;
  const steps = loadWorkflowFiles().flatMap(({ file, workflow }) =>
    Object.entries(workflow.jobs ?? {}).flatMap(([jobId, job]) =>
      (job.steps ?? [])
        .filter((step) => startsArtillery.test(String(step.run ?? '')))
        .map((step) => ({
          step: `${file}/${jobId}/${step.name}`,
          disabled: step.env?.ARTILLERY_DISABLE_TELEMETRY,
        })),
    ),
  );

  expect(steps).toStrictEqual(
    [
      'ci-verify.yml/e2e/Run Cucumber support tests',
      'load-test.yml/ci/Run Artillery load test',
      'load-test.yml/behavior/Run Artillery behavior test',
      'load-test.yml/behavior/Run Artillery stress test (advisory)',
    ].map((step) => ({ step, disabled: 'true' })),
  );
});
