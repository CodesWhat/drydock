// Regression guard for security-dast-web.yml's ZAP/Nuclei job split.
//
// Before v1.7.0-rc.6, ZAP and Nuclei ran as steps inside one job sharing a
// single 40-minute budget. The ZAP full active scan alone regularly takes
// ~39m46s against the live site, so it consumed the whole budget and Nuclei's
// steps never got a turn: the Nuclei report file was never written, and the
// severity-gate and SARIF-upload steps ran (or were skipped) against a file
// that did not exist. This had never once completed successfully.
//
// The failure was silent: the workflow only runs on a Wednesday cron with no
// pull_request trigger, so nothing forced anyone to look at it, and it stayed
// broken for an unknown number of weeks before anyone noticed. A green run of
// this test suite does not prove ZAP/Nuclei themselves still work -- it only
// pins the job shape (separate jobs, no cross-job `needs`, each with its own
// timeout and its own report file) that made the original bug possible to
// reintroduce silently. If this file is ever deleted because "the workflow
// passes fine," that is exactly the blind spot it exists to close.

import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  getWorkflowStep as getWorkflowStepFrom,
  loadWorkflow as loadWorkflowFrom,
} from './workflow-test-utils';

const workflowPath = fileURLToPath(new URL('../workflows/security-dast-web.yml', import.meta.url));
const loadWorkflow = loadWorkflowFrom.bind(undefined, workflowPath);
const getWorkflowStep = getWorkflowStepFrom.bind(undefined, workflowPath);

const ZAP_JOB = 'dast-web-zap';
const NUCLEI_JOB = 'dast-web-nuclei';

test('ZAP and Nuclei run as separate top-level jobs, not steps in one job', () => {
  const workflow = loadWorkflow();

  expect(workflow.jobs?.[ZAP_JOB]).toBeDefined();
  expect(workflow.jobs?.[NUCLEI_JOB]).toBeDefined();
  expect(workflow.jobs?.[ZAP_JOB]).not.toBe(workflow.jobs?.[NUCLEI_JOB]);
});

test('neither DAST job depends on the other, so they run in parallel', () => {
  const workflow = loadWorkflow();

  // A `needs` edge between these two would recreate the sequential-budget
  // failure even with separate timeouts: a slow ZAP run would still delay
  // Nuclei past a scheduled window instead of the two racing independently.
  //
  // Only the edge BETWEEN them matters. A shared prerequisite (say both
  // needing a `prepare-dast` job) still lets them run in parallel, so assert
  // the sibling is absent rather than that `needs` is unset. `needs` is a
  // string when there is one dependency and an array when there are several.
  const dependenciesOf = (jobId: string): string[] => {
    const needs = workflow.jobs?.[jobId]?.needs;
    if (needs === undefined) {
      return [];
    }
    return Array.isArray(needs) ? needs : [needs];
  };

  expect(dependenciesOf(ZAP_JOB)).not.toContain(NUCLEI_JOB);
  expect(dependenciesOf(NUCLEI_JOB)).not.toContain(ZAP_JOB);
});

test("ZAP's own budget exceeds the measured full-scan duration", () => {
  const workflow = loadWorkflow();

  const zapTimeout = workflow.jobs?.[ZAP_JOB]?.['timeout-minutes'];
  const nucleiTimeout = workflow.jobs?.[NUCLEI_JOB]?.['timeout-minutes'];

  // Measured full active scan against getdrydock.com: ~39m46s. Floor of 45
  // (not a pin on the current 60) so raising the budget later doesn't fail
  // this test, but lowering it back under the known scan duration does.
  expect(zapTimeout).toBeGreaterThanOrEqual(45);
  expect(typeof nucleiTimeout).toBe('number');
});

test('the ZAP full scan bounds its spider and active scan inside the job budget', () => {
  // Both weekly runs to date (32948622205, 33630040351) were cancelled at the
  // 60-minute job timeout: unbounded, the spider plus the full active scan
  // against the docs site outgrows the budget and no report is written, so
  // the gate never fires. The scan step caps each phase and the caps have to
  // leave room for startup, the passive scan and the report.
  const workflow = loadWorkflow();
  const zapTimeout = workflow.jobs?.[ZAP_JOB]?.['timeout-minutes'];
  const scanStep = getWorkflowStep(ZAP_JOB, 'Run ZAP full scan');
  const cmdOptions = scanStep?.with?.cmd_options?.toString() ?? '';

  const spiderMinutes = Number(cmdOptions.match(/(?:^|\s)-m\s+(\d+)/u)?.[1]);
  const scanMinutes = Number(cmdOptions.match(/scanner\.maxScanDurationInMins=(\d+)/u)?.[1]);
  const ruleMinutes = Number(cmdOptions.match(/scanner\.maxRuleDurationInMins=(\d+)/u)?.[1]);

  // Floors, not pins: the caps may move as the site grows, but a cap small
  // enough to skip most of the scan would pass the budget check below while
  // gutting the gate. 5 minutes of spidering and 20 of active scanning are
  // the least that still covers the docs site's route set.
  expect(spiderMinutes).toBeGreaterThanOrEqual(5);
  expect(scanMinutes).toBeGreaterThanOrEqual(20);
  expect(ruleMinutes).toBeGreaterThanOrEqual(1);
  expect(ruleMinutes).toBeLessThanOrEqual(scanMinutes);
  // 15 minutes of headroom for ZAP startup, the passive scan and the report.
  expect(spiderMinutes + scanMinutes).toBeLessThanOrEqual(Number(zapTimeout) - 15);
});

test('Nuclei steps live in the Nuclei job, not the ZAP job', () => {
  const nucleiScanStep = getWorkflowStep(NUCLEI_JOB, 'Run Nuclei scan');
  expect(nucleiScanStep?.uses).toContain('projectdiscovery/nuclei-action');
  expect(nucleiScanStep?.id).toBe('nuclei_scan');

  expect(getWorkflowStep(ZAP_JOB, 'Run Nuclei scan')).toBeUndefined();

  const zapSteps = loadWorkflow().jobs?.[ZAP_JOB]?.steps ?? [];
  expect(zapSteps.some((step) => step.uses?.includes('nuclei-action'))).toBe(false);

  const nucleiSteps = loadWorkflow().jobs?.[NUCLEI_JOB]?.steps ?? [];
  expect(
    nucleiSteps.some(
      (step) =>
        step.uses?.includes('zaproxy/action-full-scan') ||
        step.uses?.includes('zaproxy/action-baseline'),
    ),
  ).toBe(false);
});

test("each scanner's gate reads a report file produced in its own job, never the sibling's", () => {
  // ZAP: the SARIF conversion step in the ZAP job reads the file ZAP's own
  // scan step produces (report_json.json is zaproxy/action-full-scan's fixed
  // output name).
  const zapConvertStep = getWorkflowStep(ZAP_JOB, 'Convert ZAP JSON report to SARIF');
  expect(zapConvertStep?.if).toContain("hashFiles('report_json.json')");
  expect(zapConvertStep?.run).toContain('--input=report_json.json');

  // The ZAP job must never reference the Nuclei job's report -- that's the
  // exact shape of the original bug (a gate reading a sibling job's file
  // that a cancelled/starved job never wrote).
  // Serialize the whole step rather than naming fields. A report path reaches
  // the shell just as well through `env:` as through `run:`, so an allow-list
  // of fields passes while the sibling reference is still live.
  const zapSteps = loadWorkflow().jobs?.[ZAP_JOB]?.steps ?? [];
  const zapReferencesNucleiReport = zapSteps.some((step) =>
    JSON.stringify(step).includes('nuclei-report'),
  );
  expect(zapReferencesNucleiReport).toBe(false);

  // Nuclei: extract the export path the scan step writes and assert the
  // severity gate in the same job reads that exact path.
  const nucleiScanStep = getWorkflowStep(NUCLEI_JOB, 'Run Nuclei scan');
  const exportMatch = nucleiScanStep?.with?.args?.toString().match(/-json-export\s+(\S+)/u);
  expect(exportMatch?.[1]).toBe('artifacts/dast/nuclei-report.json');

  const nucleiGateStep = getWorkflowStep(NUCLEI_JOB, 'Enforce Nuclei severity gate (medium+)');
  expect(nucleiGateStep?.run).toContain(`report="${exportMatch?.[1]}"`);

  // The Nuclei job must never reference the ZAP job's report file either.
  const nucleiSteps = loadWorkflow().jobs?.[NUCLEI_JOB]?.steps ?? [];
  const nucleiReferencesZapReport = nucleiSteps.some(
    (step) =>
      step.run?.includes('report_json.json') ||
      step.if?.includes('report_json.json') ||
      JSON.stringify(step.with ?? {}).includes('report_json.json'),
  );
  expect(nucleiReferencesZapReport).toBe(false);
});

// --- Vercel firewall challenge preflight -----------------------------------
//
// The Vercel firewall (owned by ops) can answer scanner traffic with a 429
// challenge page (`x-vercel-mitigated: challenge`). ZAP exits 2 on those pages
// and Nuclei writes an empty report its gate reads as "no findings", so a
// challenged run reported a result that said nothing about the site. Each job
// now probes its target first and skips the scan, report and SARIF steps when
// it sees a challenge.

const PREFLIGHT_STEP = 'Preflight, detect Vercel firewall challenge';
const NOT_CHALLENGED = "steps.preflight.outputs.challenged != 'true'";

const SCAN_STEPS_BY_JOB: Record<string, string> = {
  'dast-web-zap': 'Run ZAP full scan',
  'dast-web-nuclei': 'Run Nuclei scan',
  'dast-demo': 'Run ZAP baseline scan',
};

test.each(Object.entries(SCAN_STEPS_BY_JOB))(
  '%s runs the challenge preflight before its scan step',
  (jobId, scanStepName) => {
    const steps = loadWorkflow().jobs?.[jobId]?.steps ?? [];
    const preflightIndex = steps.findIndex((step) => step.name === PREFLIGHT_STEP);
    const scanIndex = steps.findIndex((step) => step.name === scanStepName);

    expect(preflightIndex).toBeGreaterThan(-1);
    expect(scanIndex).toBeGreaterThan(preflightIndex);
    expect(steps[preflightIndex]?.id).toBe('preflight');
    expect(steps[preflightIndex]?.run).toContain('x-vercel-mitigated');
    expect(steps[preflightIndex]?.run).toContain('::warning::');
    expect(steps[preflightIndex]?.run).toContain('GITHUB_STEP_SUMMARY');
  },
);

test('every step after the preflight is gated on the challenge result', () => {
  const workflow = loadWorkflow();

  for (const jobId of Object.keys(SCAN_STEPS_BY_JOB)) {
    const steps = workflow.jobs?.[jobId]?.steps ?? [];
    const preflightIndex = steps.findIndex((step) => step.name === PREFLIGHT_STEP);
    const gated = steps.slice(preflightIndex + 1);

    expect(gated.length).toBeGreaterThan(0);
    for (const step of gated) {
      // `always()` alone would still run the report, SARIF and summary steps
      // against the files a skipped scan never wrote.
      expect(step.if, `${jobId}: "${step.name}"`).toContain(NOT_CHALLENGED);
    }
  }
});

test('the preflight targets the same URL its job scans', () => {
  const workflow = loadWorkflow();
  const expected: Record<string, string> = {
    'dast-web-zap': 'https://getdrydock.com',
    'dast-web-nuclei': 'https://getdrydock.com',
    'dast-demo': 'https://demo.getdrydock.com',
  };

  for (const [jobId, url] of Object.entries(expected)) {
    const steps = workflow.jobs?.[jobId]?.steps ?? [];
    const preflight = steps.find((step) => step.name === PREFLIGHT_STEP);
    expect(preflight?.env?.TARGET_URL).toBe(url);
  }
  expect(getWorkflowStep(ZAP_JOB, 'Run ZAP full scan')?.with?.target).toBe(
    'https://getdrydock.com',
  );
  expect(getWorkflowStep('dast-demo', 'Run ZAP baseline scan')?.with?.target).toBe(
    'https://demo.getdrydock.com',
  );
});

test('the ZAP scans throttle the spider and the active scanner', () => {
  const full = getWorkflowStep(ZAP_JOB, 'Run ZAP full scan')?.with?.cmd_options?.toString() ?? '';
  expect(full).toMatch(/-config spider\.thread=\d+/u);
  expect(full).toMatch(/-config scanner\.hostPerScan=1(?:\s|")/u);
  expect(full).toMatch(/-config scanner\.threadPerHost=\d+/u);
  expect(full).toMatch(/-config scanner\.delayInMs=\d+/u);

  const baseline =
    getWorkflowStep('dast-demo', 'Run ZAP baseline scan')?.with?.cmd_options?.toString() ?? '';
  expect(baseline).toMatch(/-config spider\.thread=\d+/u);
});

describe('preflight script behavior', () => {
  const execFileAsync = promisify(execFile);
  let server: Server;
  let baseUrl: string;
  let workDir: string;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'dast-preflight-'));
    server = createServer((request, response) => {
      if (request.url === '/rate-limited') {
        response.writeHead(429, { 'content-type': 'text/html' });
      } else if (request.url === '/mitigated') {
        response.writeHead(200, { 'X-Vercel-Mitigated': 'challenge' });
      } else {
        response.writeHead(200, { 'x-vercel-mitigated': 'bypass' });
      }
      response.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(workDir, { recursive: true, force: true });
  });

  async function runPreflight(path: string) {
    const script = getWorkflowStep(ZAP_JOB, PREFLIGHT_STEP)?.run ?? '';
    const output = join(workDir, 'github-output');
    const summary = join(workDir, 'step-summary');
    writeFileSync(output, '');
    writeFileSync(summary, '');

    const { stdout } = await execFileAsync('bash', ['-c', script], {
      env: {
        ...process.env,
        TARGET_URL: `${baseUrl}${path}`,
        TARGET_LABEL: 'ZAP full scan (test)',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    return {
      stdout,
      output: readFileSync(output, 'utf8'),
      summary: readFileSync(summary, 'utf8'),
    };
  }

  test('a 429 response marks the run challenged, warns and writes a skip summary', async () => {
    const result = await runPreflight('/rate-limited');

    expect(result.output).toContain('challenged=true');
    expect(result.stdout).toContain('::warning::');
    expect(result.summary).toContain('skipped');
    expect(result.summary).toContain('HTTP 429');
  });

  test('x-vercel-mitigated: challenge on a 200 marks the run challenged', async () => {
    const result = await runPreflight('/mitigated');

    expect(result.output).toContain('challenged=true');
    expect(result.summary).toContain('x-vercel-mitigated=challenge');
  });

  test('a normal response lets the scan run', async () => {
    const result = await runPreflight('/ok');

    expect(result.output).toContain('challenged=false');
    expect(result.stdout).not.toContain('::warning::');
    expect(result.summary).toBe('');
  });
});
