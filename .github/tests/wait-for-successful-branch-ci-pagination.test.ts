import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'yaml';

// GHA-05: executes the real polling `run:` block against a page-aware curl stub.
// The workflow's run listing is newest-first and shared with pull_request runs,
// so the qualifying main push run can sit past page one.
const actionPath = fileURLToPath(
  new URL('../actions/wait-for-successful-branch-ci/action.yml', import.meta.url),
);

interface CompositeAction {
  inputs?: Record<string, { default?: string }>;
  runs?: { steps?: Array<{ name?: string; env?: Record<string, string>; run?: string }> };
}

const action = yaml.parse(readFileSync(actionPath, 'utf8')) as CompositeAction;
const pollStep = action.runs?.steps?.find(
  (step) => step.name === 'Wait for successful branch CI on target SHA',
);

const TARGET_SHA = 'b'.repeat(40);
const PAGE_SIZE = 100;

type Run = {
  id: number;
  head_sha: string;
  event: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  html_url: string;
};

let nextId = 1;
function run(event: string, conclusion: string | null, headSha = TARGET_SHA): Run {
  return {
    id: nextId++,
    head_sha: headSha,
    event,
    head_branch: 'main',
    status: conclusion ? 'completed' : 'in_progress',
    conclusion,
    html_url: 'https://example.invalid/run',
  };
}

/** A page of unrelated fork PR runs, like the ones crowding the real listing. */
function fillerRuns(count: number): Run[] {
  return Array.from({ length: count }, () => run('pull_request', 'success', 'f'.repeat(40)));
}

const stubCurl = `#!/usr/bin/env bash
out=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) out="$2"; shift 2 ;;
    -H|--connect-timeout|--max-time|--retry|--retry-max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "$url" >> "\${PAGES_DIR}/requests.log"
page="\${url##*page=}"
file="\${PAGES_DIR}/page-\${page}.json"
if [ -f "$file" ]; then body="$(cat "$file")"; else body='{"workflow_runs":[]}'; fi
printf '%s' "$body" > "$out"
`;

interface PollResult {
  status: number;
  stdout: string;
  requests: string[];
}

function poll(pages: Run[][], extraEnv: Record<string, string> = {}): PollResult {
  const workdir = mkdtempSync(join(tmpdir(), 'wait-for-ci-pagination-'));
  try {
    const stubDir = join(workdir, 'bin');
    const pagesDir = join(workdir, 'pages');
    mkdirSync(stubDir);
    mkdirSync(pagesDir);
    writeFileSync(join(stubDir, 'curl'), stubCurl, { mode: 0o755 });
    pages.forEach((runs, index) => {
      writeFileSync(
        join(pagesDir, `page-${index + 1}.json`),
        JSON.stringify({ total_count: 999, workflow_runs: runs }),
      );
    });
    const scriptPath = join(workdir, 'poll.sh');
    writeFileSync(scriptPath, pollStep?.run ?? 'exit 99');

    let status = 0;
    let stdout = '';
    try {
      stdout = execFileSync('bash', [scriptPath], {
        encoding: 'utf8',
        env: {
          PATH: `${stubDir}:${process.env.PATH ?? ''}`,
          GH_TOKEN: 'test-credential',
          RUNNER_TEMP: workdir,
          PAGES_DIR: pagesDir,
          GITHUB_API_URL: 'https://api.example.invalid',
          GITHUB_REPOSITORY: 'CodesWhat/drydock',
          TARGET_SHA,
          MAX_ATTEMPTS: '1',
          SLEEP_SECONDS: '0',
          ALLOW_DISPATCH_EVENTS: 'false',
          MAX_PAGES: '30',
          workflow_id: '123',
          workflow_name: 'CI Verify',
          ...extraEnv,
        },
      });
    } catch (error) {
      const failure = error as { status?: number; stdout?: string };
      status = failure.status ?? 1;
      stdout = failure.stdout ?? '';
    }

    let requests: string[] = [];
    try {
      requests = readFileSync(join(pagesDir, 'requests.log'), 'utf8').trim().split('\n');
    } catch {
      requests = [];
    }
    return { status, stdout, requests };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

test('finds a successful run on page two even though page one holds a failed run', () => {
  const pageOne = [run('push', 'failure'), ...fillerRuns(PAGE_SIZE - 1)];
  const pageTwo = [run('push', 'success'), ...fillerRuns(10)];

  const result = poll([pageOne, pageTwo]);

  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Found successful CI Verify branch push run');
  expect(result.requests).toHaveLength(2);
  expect(result.requests[0]).toContain('per_page=100&page=1');
  expect(result.requests[1]).toContain('per_page=100&page=2');
});

test('finds a successful run on page three behind two pages of unrelated PR runs', () => {
  const result = poll([
    fillerRuns(PAGE_SIZE),
    fillerRuns(PAGE_SIZE),
    [run('push', 'success'), ...fillerRuns(5)],
  ]);

  expect(result.status).toBe(0);
  expect(result.requests).toHaveLength(3);
});

test('stops paging as soon as a success is found', () => {
  const result = poll([
    [run('push', 'success'), ...fillerRuns(PAGE_SIZE - 1)],
    [run('push', 'failure')],
  ]);

  expect(result.status).toBe(0);
  expect(result.requests).toHaveLength(1);
});

test('a failed run with nothing better after the last page fails the gate', () => {
  const pageOne = [run('push', 'failure'), ...fillerRuns(PAGE_SIZE - 1)];
  const pageTwo = fillerRuns(3);

  const result = poll([pageOne, pageTwo]);

  expect(result.status).toBe(1);
  expect(result.stdout).toContain('completed without success');
  expect(result.requests).toHaveLength(2);
});

test('a failed run on page one is not final while pages remain unread', () => {
  const pageOne = [run('push', 'failure'), ...fillerRuns(PAGE_SIZE - 1)];

  const result = poll([pageOne, fillerRuns(PAGE_SIZE)], { MAX_PAGES: '2' });

  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Timed out waiting for successful');
  expect(result.stdout).not.toContain('completed without success');
});

test('an in-progress run on a later page keeps the gate waiting instead of failing it', () => {
  const pageOne = [run('push', 'failure'), ...fillerRuns(PAGE_SIZE - 1)];
  const pageTwo = [run('push', null), ...fillerRuns(2)];

  const result = poll([pageOne, pageTwo]);

  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Timed out waiting for successful');
});

test('only push runs on the target SHA count, whatever page they are on', () => {
  const pageOne = fillerRuns(PAGE_SIZE);
  const pageTwo = [
    run('pull_request', 'success'),
    run('push', 'success', 'c'.repeat(40)),
    run('workflow_dispatch', 'success'),
  ];

  const result = poll([pageOne, pageTwo]);

  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Timed out waiting for successful');
});

test('max-pages defaults to 30 and is wired into the poll step', () => {
  expect(action.inputs?.['max-pages']?.default).toBe('30');
  expect(pollStep?.env?.MAX_PAGES).toBe('${{ inputs.max-pages }}');
});
