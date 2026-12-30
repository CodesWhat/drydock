import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getWorkflowStep, loadWorkflow } from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/ci-verify.yml', import.meta.url));
const loadTestScript = fileURLToPath(new URL('../../scripts/run-load-test.sh', import.meta.url));
const job = 'dast-zap-baseline';
const compose = 'docker compose -p drydock-zap -f test/qa-compose.yml';
const step = (name: string) => getWorkflowStep(workflowPath, job, name);

test('DAST bounds fixture download retries before starting the complete QA stack', () => {
  const names = (loadWorkflow(workflowPath).jobs?.[job]?.steps ?? []).map(({ name }) => name);
  const pull = step('Pull QA fixture images');

  expect(pull).toMatchObject({
    uses: 'nick-fields/retry@ad984534de44a9489a53aefd81eb77f87c70dc60',
    with: { timeout_minutes: 5, max_attempts: 3, retry_wait_seconds: 30 },
  });
  expect(pull?.['continue-on-error']).toBeUndefined();
  expect(pull?.with?.continue_on_error).toBeUndefined();
  expect(pull?.if).toBeUndefined();
  const pullIndex = names.indexOf('Pull QA fixture images');
  // Compose interpolates the QA hashes, and drydock:dev only exists once loaded.
  expect(pullIndex).toBeGreaterThan(names.indexOf('Load QA image'));
  expect(pullIndex).toBeGreaterThan(names.indexOf('Generate QA credentials'));
  expect(pullIndex).toBeLessThan(names.indexOf('Start QA stack'));
});

test('DAST startup cannot pull outside the retry boundary', () => {
  const start = step('Start QA stack');

  expect(start?.run).toBe(`${compose} up -d --pull never`);
  expect(start?.uses).toBeUndefined();
  expect(start?.['continue-on-error']).toBeUndefined();
});

test.each([
  { inspectExit: 0, pullExit: 0, expectedExit: 0 },
  { inspectExit: 7, pullExit: 0, expectedExit: 7 },
  { inspectExit: 0, pullExit: 9, expectedExit: 9 },
])('DAST pull command fails closed for inspect=$inspectExit, pull=$pullExit', (scenario) => {
  const command = step('Pull QA fixture images')?.with?.command;
  expect(typeof command).toBe('string');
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
  expect(result.stderr.trim().split('\n')).toEqual([
    'image inspect drydock:dev',
    ...(scenario.inspectExit === 0
      ? ['compose -p drydock-zap -f test/qa-compose.yml pull --policy missing']
      : []),
  ]);
});

// Runs the real script with docker and the network stubbed. The stubbed `up`
// fails, which ends the script before it reaches the health wait and Artillery.
test.each([
  { failures: 0, pulls: 1, started: true },
  { failures: 2, pulls: 3, started: true },
  { failures: 3, pulls: 3, started: false },
])('load test retries $failures failed fixture pulls before startup', (scenario) => {
  const dir = mkdtempSync(join(tmpdir(), 'load-test-pull-'));
  const log = join(dir, 'calls.log');
  const stubs: Record<string, string> = {
    docker: `printf '%s\\n' "$*" >>"${log}"
case " $* " in
*" pull "*) [ "$(grep -c ' pull ' "${log}")" -gt ${scenario.failures} ] ;;
*" up "*) exit 42 ;;
esac`,
    lsof: 'exit 1',
    sleep: 'exit 0',
  };

  try {
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    const result = spawnSync('bash', [loadTestScript], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        DD_LOAD_TEST_PORT: '3999',
      },
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    const pulls = calls.filter((call) => call.includes(' pull '));
    const ups = calls.filter((call) => call.includes(' up '));

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(scenario.started ? 42 : 1);
    expect(pulls).toHaveLength(scenario.pulls);
    for (const pull of pulls) {
      expect(pull).toMatch(/ pull --policy missing$/u);
    }
    expect(ups).toHaveLength(scenario.started ? 1 : 0);
    for (const up of ups) {
      expect(up).toMatch(/ up -d --pull never$/u);
      expect(calls.indexOf(up)).toBeGreaterThan(calls.lastIndexOf(pulls.at(-1) as string));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
