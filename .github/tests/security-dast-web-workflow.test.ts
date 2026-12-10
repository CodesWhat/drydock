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

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

// --- Localhost-only targets ---------------------------------------------------
//
// Fleet rule (security.md): ZAP and Nuclei never target a deployed site. Each
// job builds its target from the checked-out source, starts it on localhost
// inside the job, and scans that. Vercel firewall exemptions are refused, so a
// deployed host as a target is a regression, not a configuration choice.

const DEMO_JOB = 'dast-demo';
const DAST_JOBS = [ZAP_JOB, NUCLEI_JOB, DEMO_JOB];
const LOCAL_TARGET = 'http://localhost:3000';

const SCAN_STEPS_BY_JOB: Record<string, string> = {
  [ZAP_JOB]: 'Run ZAP full scan',
  [NUCLEI_JOB]: 'Run Nuclei scan',
  [DEMO_JOB]: 'Run ZAP baseline scan',
};

const START_STEPS_BY_JOB: Record<string, string> = {
  [ZAP_JOB]: 'Start site on localhost',
  [NUCLEI_JOB]: 'Start site on localhost',
  [DEMO_JOB]: 'Start demo on localhost',
};

test('no DAST job targets an https:// deployed host', () => {
  const workflow = loadWorkflow();

  for (const jobId of DAST_JOBS) {
    const job = JSON.stringify(workflow.jobs?.[jobId]);
    // The artifact link in the step summary and the SARIF schema URL are not targets.
    const targetish = job.match(/https?:\/\/[^\s"\\)]+/gu) ?? [];
    const offenders = targetish.filter(
      (url) =>
        !url.startsWith('http://localhost:') &&
        !url.startsWith('http://127.0.0.1:') &&
        !url.startsWith('https://github.com/') &&
        !url.startsWith('https://json.schemastore.org/'),
    );
    expect(offenders, jobId).toEqual([]);
    expect(job, jobId).not.toMatch(/(?:https?:\/\/|--target=|-u )\S*getdrydock\.com/u);
  }
});

test.each(Object.entries(SCAN_STEPS_BY_JOB))('%s scans localhost', (jobId, scanStepName) => {
  const step = getWorkflowStep(jobId, scanStepName);
  const target = step?.with?.target?.toString() ?? step?.with?.args?.toString() ?? '';

  expect(target).toContain(LOCAL_TARGET);
});

test.each(Object.entries(START_STEPS_BY_JOB))(
  '%s starts its target on 127.0.0.1 before scanning',
  (jobId, startStepName) => {
    const steps = loadWorkflow().jobs?.[jobId]?.steps ?? [];
    const startIndex = steps.findIndex((step) => step.name === startStepName);
    const scanIndex = steps.findIndex((step) => step.name === SCAN_STEPS_BY_JOB[jobId]);

    expect(startIndex).toBeGreaterThan(-1);
    expect(scanIndex).toBeGreaterThan(startIndex);
    const run = steps[startIndex]?.run ?? '';
    expect(run).toContain('127.0.0.1');
    expect(run).toContain('3000');
    // A readiness loop that fails the step, not a bare sleep.
    expect(run).toContain('curl');
    expect(run).toContain('exit 1');
  },
);

test('the site jobs build apps/web from source before starting it', () => {
  for (const jobId of [ZAP_JOB, NUCLEI_JOB]) {
    const steps = loadWorkflow().jobs?.[jobId]?.steps ?? [];
    const names = steps.map((step) => step.name);

    expect(names.indexOf('Install apps/web dependencies')).toBeGreaterThan(-1);
    expect(names.indexOf('Sync docs content')).toBeGreaterThan(
      names.indexOf('Install apps/web dependencies'),
    );
    expect(names.indexOf('Build site (Next.js)')).toBeGreaterThan(
      names.indexOf('Sync docs content'),
    );
    expect(names.indexOf('Start site on localhost')).toBeGreaterThan(
      names.indexOf('Build site (Next.js)'),
    );
    expect(getWorkflowStep(jobId, 'Sync docs content')?.run).toContain('sync:docs');
  }
});

test('the demo job builds apps/demo from source before starting it', () => {
  const names = (loadWorkflow().jobs?.[DEMO_JOB]?.steps ?? []).map((step) => step.name);

  expect(names.indexOf('Build demo')).toBeGreaterThan(names.indexOf('Install demo dependencies'));
  expect(names.indexOf('Start demo on localhost')).toBeGreaterThan(names.indexOf('Build demo'));
});

test('the site jobs add the vercel.json headers in front of next start', () => {
  for (const jobId of [ZAP_JOB, NUCLEI_JOB]) {
    const run = getWorkflowStep(jobId, 'Start site on localhost')?.run ?? '';

    expect(run).toContain('next start -H 127.0.0.1 -p 3001');
    expect(run).toMatch(/scripts\/dast-vercel-headers-proxy\.mjs"? vercel\.json 3000 3001/u);
  }
});

test('the demo is served with its vercel.json headers, not a bare preview server', () => {
  const run = getWorkflowStep(DEMO_JOB, 'Start demo on localhost')?.run ?? '';

  expect(run).toContain('scripts/serve-dist.mjs');
  expect(run).not.toContain('vite preview');
});

test('the ZAP scans keep the pinned image digest and the public-site rules file', () => {
  for (const [jobId, stepName] of [
    [ZAP_JOB, 'Run ZAP full scan'],
    [DEMO_JOB, 'Run ZAP baseline scan'],
  ] as const) {
    const withBlock = getWorkflowStep(jobId, stepName)?.with;
    expect(withBlock?.docker_name?.toString()).toMatch(/@sha256:[0-9a-f]{64}/u);
    expect(withBlock?.rules_file_name).toBe('.zap/rules-public-site.tsv');
  }
});

test('no Vercel challenge handling is left in the workflow', () => {
  const raw = JSON.stringify(loadWorkflow());
  expect(raw).not.toContain('preflight');
  expect(raw).not.toContain('x-vercel-mitigated');
  expect(raw).not.toContain('dast-vercel-challenge-probe');
});

test('the ZAP scans throttle the spider and the active scanner', () => {
  const full = getWorkflowStep(ZAP_JOB, 'Run ZAP full scan')?.with?.cmd_options?.toString() ?? '';
  expect(full).toMatch(/-config spider\.thread=\d+/u);
  expect(full).toMatch(/-config scanner\.hostPerScan=1(?:\s|")/u);
  expect(full).toMatch(/-config scanner\.threadPerHost=\d+/u);
  expect(full).toMatch(/-config scanner\.delayInMs=\d+/u);

  const baseline =
    getWorkflowStep(DEMO_JOB, 'Run ZAP baseline scan')?.with?.cmd_options?.toString() ?? '';
  expect(baseline).toMatch(/-config spider\.thread=\d+/u);
});

test('the Nuclei severity gate still fails on medium+ findings and on a failed scan', () => {
  const run = getWorkflowStep(NUCLEI_JOB, 'Enforce Nuclei severity gate (medium+)')?.run ?? '';

  expect(run).toContain('medium|high|critical');
  expect(run).toContain('SCAN_OUTCOME');
  expect(run).toContain('exit 1');
});

test('public-site SARIF conversions pass the public-site rules file, the app scan does not', () => {
  const readText = (name: string) =>
    readFileSync(fileURLToPath(new URL(`../workflows/${name}`, import.meta.url)), 'utf8');
  const converterCalls = (text: string) =>
    [...text.matchAll(/node scripts\/zap-json-to-sarif\.mjs(?:[^\n\\]|\\\n)*/g)].map(
      (match) => match[0],
    );

  const publicCalls = converterCalls(readText('security-dast-web.yml'));
  expect(publicCalls).toHaveLength(2);
  for (const call of publicCalls) {
    expect(call).toContain('--ignore-rules=.zap/rules-public-site.tsv');
  }

  const appCalls = converterCalls(readText('ci-verify.yml'));
  expect(appCalls.length).toBeGreaterThan(0);
  for (const call of appCalls) {
    expect(call).not.toContain('--ignore-rules');
  }
});
