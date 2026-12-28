import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

import {
  getWorkflowStep as getWorkflowStepFrom,
  loadWorkflow as loadWorkflowFrom,
} from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/e2e-playwright.yml', import.meta.url));
const qaComposePath = fileURLToPath(new URL('../../test/qa-compose.yml', import.meta.url));
const playwrightConfigPath = fileURLToPath(
  new URL('../../e2e/playwright.config.ts', import.meta.url),
);
const authSetupPath = fileURLToPath(new URL('../../e2e/playwright/auth.setup.ts', import.meta.url));
const fileWatcherComposePath = fileURLToPath(
  new URL('../../test/qa-compose.file-watcher.yml', import.meta.url),
);
const fileWatcherFixturePath = fileURLToPath(
  new URL('../../test/fixtures/file-watcher-images.yml', import.meta.url),
);
const loadWorkflow = loadWorkflowFrom.bind(undefined, workflowPath);
const getWorkflowStep = getWorkflowStepFrom.bind(undefined, workflowPath);
// The Playwright stack is qa-compose.yml plus the file watcher override that
// watcher-images.spec.ts needs. Every compose call in the job names both.
const composeFiles = '-f test/qa-compose.yml -f test/qa-compose.file-watcher.yml';

test('required Playwright job publishes a stable plain-text check name', () => {
  expect(loadWorkflow().jobs?.playwright?.name).toBe('E2E: Playwright');
});

test('Playwright bounds fixture download retries before starting the complete QA stack', () => {
  const steps = loadWorkflow().jobs?.playwright?.steps ?? [];
  const pull = getWorkflowStep('playwright', 'Pull QA fixture images');
  expect(pull).toMatchObject({
    uses: 'nick-fields/retry@ad984534de44a9489a53aefd81eb77f87c70dc60',
    with: { timeout_minutes: 5, max_attempts: 3, retry_wait_seconds: 30 },
  });
  expect(pull?.['continue-on-error']).toBeUndefined();
  expect(pull?.with?.continue_on_error).toBeUndefined();
  expect(pull?.if).toBeUndefined();
  const pullIndex = steps.findIndex((step) => step.name === 'Pull QA fixture images');
  expect(pullIndex).toBeGreaterThan(
    steps.findIndex((step) => step.name === 'Docker build (QA image)'),
  );
  expect(pullIndex).toBeLessThan(steps.findIndex((step) => step.name === 'Start QA stack'));
});

test('Playwright startup cannot pull outside the retry boundary or retry startup failures', () => {
  const start = getWorkflowStep('playwright', 'Start QA stack');
  expect(start?.run).toBe(
    `docker compose -p drydock-playwright ${composeFiles} up -d --pull never`,
  );
  expect(start?.uses).toBeUndefined();
  expect(start?.['continue-on-error']).toBeUndefined();
});

test.each([
  { inspectExit: 0, pullExit: 0, expectedExit: 0 },
  { inspectExit: 7, pullExit: 0, expectedExit: 7 },
  { inspectExit: 0, pullExit: 9, expectedExit: 9 },
])('QA pull command fails closed for inspect=$inspectExit, pull=$pullExit', (scenario) => {
  const command = getWorkflowStep('playwright', 'Pull QA fixture images')?.with?.command;
  expect(typeof command).toBe('string');
  // Only Docker is replaced. Execute the actual workflow shell command without
  // contacting a registry or changing the developer's running QA containers.
  const result = spawnSync(
    'bash',
    [
      '-c',
      `docker() {
      printf '%s\\n' "$*" >&2
      if [ "$1" = image ]; then return ${scenario.inspectExit}; fi
      return ${scenario.pullExit}
    }
    ${command}`,
    ],
    { encoding: 'utf8', timeout: 5000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(scenario.expectedExit);
  const calls = result.stderr.trim().split('\n');
  expect(calls).toEqual([
    'image inspect drydock:dev',
    ...(scenario.inspectExit === 0
      ? [`compose -p drydock-playwright ${composeFiles} pull --policy missing`]
      : []),
  ]);
});

test('Playwright workflow disables browser downloads for host-side npm installs', () => {
  const workflow = loadWorkflow();

  expect(workflow.env).toMatchObject({
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  });
  expect(getWorkflowStep('playwright', 'Install ui dependencies')).toMatchObject({
    uses: 'nick-fields/retry@ad984534de44a9489a53aefd81eb77f87c70dc60',
    with: {
      command: 'cd ui && npm ci',
    },
  });
});

test('Playwright can be dispatched against a frozen release candidate', () => {
  const workflow = loadWorkflow();

  expect(workflow.on).toHaveProperty('workflow_dispatch');
  expect(getWorkflowStep('changes', 'Filter paths')?.with?.base).toContain(
    "github.event_name == 'workflow_dispatch'",
  );
  expect(workflow.jobs?.playwright?.if).toContain("github.event_name == 'workflow_dispatch'");
  expect(workflow.jobs?.changes?.if).toBeUndefined();
  expect(workflow.jobs?.playwright?.needs).toStrictEqual(['changes']);
});

test('Playwright QA isolates the full browser suite from the production API request budget', () => {
  const qaCompose = readFileSync(qaComposePath, 'utf8');

  expect(qaCompose).toMatch(/^\s*-\s+DD_SERVER_RATELIMIT_MAX=10000\s*$/mu);
  expect(qaCompose).toMatch(/^\s*-\s+DD_ICON_PROXY_RATE_LIMIT_MAX=1000\s*$/mu);
});

test('Playwright QA fails closed when required remote fixtures cannot be seeded', () => {
  const qaCompose = yaml.parse(readFileSync(qaComposePath, 'utf8')) as {
    services?: Record<
      string,
      {
        command?: string[];
        depends_on?: Record<string, { condition?: string }>;
        volumes?: string[];
      }
    >;
  };

  expect(qaCompose.services?.drydock?.depends_on?.['remote-bootstrap']).toStrictEqual({
    condition: 'service_completed_successfully',
  });
  const remoteBootstrap = qaCompose.services?.['remote-bootstrap'];
  expect(remoteBootstrap?.volumes).toContain('/var/run/docker.sock:/var/run/docker-host.sock');
  const bootstrapCommand = remoteBootstrap?.command?.join('\n') ?? '';
  expect(bootstrapCommand).toContain('set -eu');
  expect(bootstrapCommand).toContain('pull_with_retry');
  expect(bootstrapCommand).toMatch(/\[\s*"\$\$attempt"\s+-ge\s+3\s*\]/u);
  expect(bootstrapCommand).toContain('docker --host "$$host_docker" pull');
  expect(bootstrapCommand).toContain('docker --host "$$host_docker" save --output "$$archive"');
  expect(bootstrapCommand).toContain('docker load --input "$$archive"');
});

test('Playwright waits for one complete QA scan before browser tests and parks background scans', () => {
  const workflow = loadWorkflow();
  const steps = workflow.jobs?.playwright?.steps ?? [];
  const authSetup = readFileSync(authSetupPath, 'utf8');
  const healthIndex = steps.findIndex((step) => step.name === 'Wait for QA health');
  const playwrightIndex = steps.findIndex((step) => step.name === 'Run Playwright tests');
  const loginIndex = authSetup.indexOf('await loginWithBasicAuth(page, credentials)');
  const readinessIndex = authSetup.indexOf('.poll(');

  expect(healthIndex).toBeGreaterThan(-1);
  expect(playwrightIndex).toBeGreaterThan(healthIndex);
  expect(getWorkflowStep('playwright', 'Wait for QA fixture readiness')).toBeUndefined();
  expect(loginIndex).toBeGreaterThan(-1);
  expect(readinessIndex).toBeGreaterThan(loginIndex);
  expect(authSetup).toContain('/api/v1/containers?limit=100');
  expect(authSetup).not.toContain('/api/v1/containers/watch');
  expect(authSetup).toContain('page.request.get');
  expect(authSetup).toContain('240_000');
  expect(authSetup).toContain('setup.setTimeout(300_000)');
  expect(authSetup).toContain('Nginx (Hooked)');
  expect(authSetup).toContain("container.labels?.['dd.group'] === 'web-stack'");
  expect(authSetup).toContain('container.result');
  expect(authSetup).toContain('container.updateAvailable === true');

  const qaCompose = yaml.parse(readFileSync(qaComposePath, 'utf8')) as {
    services?: Record<string, { environment?: string[] }>;
  };
  const environment = qaCompose.services?.drydock?.environment ?? [];
  expect(environment).toContain('DD_WATCHER_LOCAL_CRON=0 0 29 2 *');
  expect(environment).toContain('DD_WATCHER_REMOTE_CRON=0 0 29 2 *');
  expect(environment).toContain('DD_WATCHER_LOCAL_JITTER=0');
  expect(environment).toContain('DD_WATCHER_REMOTE_JITTER=0');
  expect(environment).toContain('DD_WATCHER_LOCAL_WATCHEVENTS=false');
  expect(environment).toContain('DD_WATCHER_REMOTE_WATCHEVENTS=false');
});

test('QA dockercompose trigger does not basename-collide with the fleet compose file', () => {
  const qaCompose = yaml.parse(readFileSync(qaComposePath, 'utf8')) as {
    services?: Record<string, { environment?: string[]; volumes?: string[] }>;
  };
  const drydock = qaCompose.services?.drydock;
  const fileVar = (drydock?.environment ?? []).find((entry) =>
    entry.startsWith('DD_ACTION_DOCKERCOMPOSE_QA_FILE='),
  );
  expect(fileVar).toBeDefined();

  // The trigger-specificity walk matches compose triggers to containers by
  // compose-file basename. Pointing the trigger at qa-compose.yml makes it
  // the winning action for the entire fleet, and every dashboard update then
  // EROFS-fails against the read-only mount instead of using the docker
  // trigger (broke e2e/playwright/dashboard.spec.ts intermittently).
  const triggerFile = fileVar?.split('=')[1] ?? '';
  const triggerBasename = triggerFile.split('/').at(-1) ?? '';
  expect(triggerBasename).not.toBe('qa-compose.yml');

  // The dedicated target file must be mounted and exist in the repo.
  const mount = (drydock?.volumes ?? []).find((volume) => volume.includes(triggerBasename));
  expect(mount).toBeDefined();
  const demoComposePath = fileURLToPath(new URL(`../../test/${triggerBasename}`, import.meta.url));
  expect(() => readFileSync(demoComposePath, 'utf8')).not.toThrow();
});

test('Playwright health fixture waits until Docker observes the unhealthy transition', () => {
  const qaCompose = yaml.parse(readFileSync(qaComposePath, 'utf8')) as {
    services?: Record<
      string,
      {
        command?: string[];
        healthcheck?: { test?: string[] };
      }
    >;
  };

  const fixture = qaCompose.services?.['health-transition'];
  const fixtureCommand = fixture?.command?.join('\n') ?? '';
  const healthcheck = fixture?.healthcheck?.test?.join('\n') ?? '';

  expect(fixtureCommand).toContain('/state/observed-unhealthy');
  expect(fixtureCommand).toContain('healthcheck did not observe unhealthy state');
  expect(healthcheck).toContain('touch /state/observed-unhealthy');
});

test('Playwright preserves first-failure evidence without retrying the whole suite', () => {
  const playwrightConfig = readFileSync(playwrightConfigPath, 'utf8');

  expect(playwrightConfig).toMatch(/^\s*retries:\s*0,\s*$/mu);
  expect(playwrightConfig).toContain("trace: 'retain-on-failure'");
});

test('every compose call in the Playwright job layers the file watcher override', () => {
  const steps = loadWorkflow().jobs?.playwright?.steps ?? [];
  const composeCalls = steps.flatMap((step) =>
    [step.run, step.with?.command]
      .filter((script): script is string => typeof script === 'string')
      .flatMap((script) => script.split('\n'))
      .filter((line) => line.includes('docker compose'))
      .map((line) => ({ step: step.name, line: line.trim() })),
  );

  // pull, up, ps, logs (health failure), logs (failure) and down
  expect(composeCalls).toHaveLength(6);
  for (const { step, line } of composeCalls) {
    expect(line, step).toContain(`-p drydock-playwright ${composeFiles} `);
  }
  expect(composeCalls.filter(({ line }) => line.endsWith('down -v --remove-orphans'))).toHaveLength(
    1,
  );
});

test('Playwright copies a fresh file watcher fixture before startup and passes it through env only', () => {
  const steps = loadWorkflow().jobs?.playwright?.steps ?? [];
  const names = steps.map((step) => step.name);
  const prepare = getWorkflowStep('playwright', 'Prepare file watcher fixture');

  expect(prepare).toBeDefined();
  expect(names.indexOf('Prepare file watcher fixture')).toBeLessThan(
    names.indexOf('Pull QA fixture images'),
  );
  expect(names.indexOf('Prepare file watcher fixture')).toBeLessThan(
    names.indexOf('Start QA stack'),
  );
  expect(prepare?.run).toContain('mktemp -d "${RUNNER_TEMP}/file-watcher.XXXXXX"');
  expect(prepare?.run).toContain(
    'cp test/fixtures/file-watcher-images.yml "${fixture_dir}/images.yml"',
  );
  expect(prepare?.run).toContain(
    'echo "DD_PLAYWRIGHT_FILE_WATCHER_DIR=${fixture_dir}" >>"${GITHUB_ENV}"',
  );
  // No expression is interpolated into a script that writes the path.
  expect(prepare?.run).not.toContain('${{');
  for (const step of steps) {
    expect(step.run ?? '', step.name).not.toContain('DD_PLAYWRIGHT_FILE_WATCHER_DIR=${{');
  }
  expect(readFileSync(fileWatcherFixturePath, 'utf8')).toMatch(/^\[\]$/mu);
});

test('the file watcher override adds a writable list watcher without touching qa-compose.yml', () => {
  const override = yaml.parse(readFileSync(fileWatcherComposePath, 'utf8')) as {
    services?: Record<string, { environment?: string[]; volumes?: string[] }>;
  };
  const qaCompose = yaml.parse(readFileSync(qaComposePath, 'utf8')) as {
    services?: Record<string, { environment?: string[] }>;
  };
  const drydock = override.services?.drydock;
  const environment = drydock?.environment ?? [];

  expect(Object.keys(override.services ?? {})).toStrictEqual(['drydock']);
  expect(environment).toContain('DD_WATCHER_IMAGELIST_PROVIDER=file');
  expect(environment).toContain('DD_WATCHER_IMAGELIST_PATH=/qa-file-watcher/images.yml');
  // Parked like the other QA watchers so no scan races the suite.
  expect(environment).toContain('DD_WATCHER_IMAGELIST_CRON=0 0 29 2 *');
  expect(environment).toContain('DD_WATCHER_IMAGELIST_JITTER=0');
  expect(environment).toContain('DD_WATCHER_IMAGELIST_WATCHFILE=false');

  // The list is replaced by rename, so the mount is its directory, writable, with a local default.
  expect(drydock?.volumes).toStrictEqual([
    '${DD_PLAYWRIGHT_FILE_WATCHER_DIR:-./.qa-file-watcher}:/qa-file-watcher',
  ]);

  // Cucumber shares qa-compose.yml and asserts its watcher set, so the base file stays as it was.
  const baseEnvironment = qaCompose.services?.drydock?.environment ?? [];
  expect(
    baseEnvironment.filter((entry) => entry.startsWith('DD_WATCHER_IMAGELIST_')),
  ).toStrictEqual([]);
});

test('the file watcher override merges with the QA stack', () => {
  const result = spawnSync(
    'docker',
    [
      'compose',
      '-f',
      qaComposePath,
      '-f',
      fileWatcherComposePath,
      'config',
      '--no-interpolate',
      '--quiet',
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') {
    // Docker is not installed here; the structure checks above still run.
    return;
  }
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
}, 30_000);
