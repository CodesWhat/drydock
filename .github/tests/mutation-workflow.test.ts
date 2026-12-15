import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import uiStrykerConfig from '../../ui/stryker.conf.mjs';
import { loadWorkflow } from './workflow-test-utils';

interface WorkflowMatrixEntry {
  name?: string;
  package?: string;
  mutate?: string;
}

const workflowPath = fileURLToPath(
  new URL('../workflows/quality-mutation-monthly.yml', import.meta.url),
);
const expectedAppMutatePatterns = [
  'api/**/*.ts',
  'agent/**/*.ts',
  'authentications/providers/**/*.ts',
  'configuration/**/*.ts',
  'debug/**/*.ts',
  'event/**/*.ts',
  'log/**/*.ts',
  'model/**/*.ts',
  'notifications/trigger-policy.ts',
  'docker/legacy-label.ts',
  'index.ts',
  'triggers/**/*.ts',
  'release-notes/**/*.ts',
  'registry/**/*.ts',
  'runtime/**/*.ts',
  'util/**/*.ts',
  'tag/**/*.ts',
  'watchers/**/*.ts',
  'store/**/*.ts',
  'registries/**/*.ts',
  'security/**/*.ts',
  'stats/**/*.ts',
  'prometheus/**/*.ts',
  '!**/*.d.ts',
  '!**/*.test.ts',
  '!**/*.test.helpers.ts',
  '!**/*.fuzz.test.ts',
  '!**/*.typecheck.ts',
  '!test/**',
  '!dist/**',
  '!coverage/**',
];

function expandMutatePatterns(cwd: string, patterns: string[]): string[] {
  const includes = patterns.filter((pattern) => pattern && !pattern.startsWith('!'));
  const excludes = patterns
    .filter((pattern) => pattern.startsWith('!'))
    .map((pattern) => pattern.slice(1));

  return [...new Set(includes.flatMap((pattern) => globSync(pattern, { cwd, exclude: excludes })))]
    .filter((path) => !path.startsWith('node_modules/'))
    .sort();
}

function splitMutateEntry(entry: WorkflowMatrixEntry): string[] {
  return (entry.mutate ?? '')
    .split(',')
    .map((pattern) => pattern.trim())
    .filter(Boolean);
}

test('mutation workflow runs monthly with 33 logical slices and aggregate count parity', () => {
  const workflow = loadWorkflow(workflowPath);

  expect(workflow.on?.schedule).toStrictEqual([{ cron: '15 6 1 * *' }]);

  const matrixEntries = workflow.jobs?.stryker?.strategy?.matrix?.include ?? [];

  expect(matrixEntries).toHaveLength(33);
  expect(new Set(matrixEntries.map((entry) => entry.name)).size).toBe(33);
  expect(new Set(matrixEntries.map((entry) => entry.package))).toStrictEqual(
    new Set(['app', 'ui']),
  );

  const aggregateRunScript = workflow.jobs?.aggregate?.steps?.find(
    (step) => step.name === 'Aggregate shard scores',
  )?.run;

  expect(aggregateRunScript).toContain('--expected-count 33');
  expect(aggregateRunScript).not.toContain('--max-missing');
  expect(aggregateRunScript).not.toContain('--allow-missing');
});

test('mutation aggregate job fails loudly instead of masking missing shards', () => {
  const workflow = loadWorkflow(workflowPath);

  // Shards stay advisory, but the aggregate job must not be continue-on-error: it is the check
  // that fails when any shard produced no report (a failed dry run uploads none).
  expect(workflow.jobs?.stryker?.['continue-on-error']).toBe(true);
  expect(workflow.jobs?.aggregate?.['continue-on-error']).toBeUndefined();

  const aggregateSteps = workflow.jobs?.aggregate?.steps ?? [];
  const aggregateStep = aggregateSteps.find((step) => step.name === 'Aggregate shard scores');
  expect(aggregateStep?.['continue-on-error']).toBeUndefined();

  const summarizeStep = aggregateSteps.find((step) => step.name === 'Summarize aggregate score');
  expect(summarizeStep?.if).toBe('always()');
});

test('mutation aggregate job verifies downloaded artifact layout before merging', () => {
  const workflow = loadWorkflow(workflowPath);
  const aggregateSteps = workflow.jobs?.aggregate?.steps ?? [];

  expect(aggregateSteps.find((step) => step.name === 'Download mutation artifacts')).toMatchObject({
    uses: 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333',
    with: {
      pattern: 'mutation-report-*',
      path: 'artifacts/mutation',
    },
  });

  const verifyStep = aggregateSteps.find((step) => step.name === 'Verify mutation artifact layout');
  expect(verifyStep).toBeDefined();
  expect(verifyStep?.run).toContain("find artifacts/mutation -type f -name 'mutation.json'");
  expect(verifyStep?.run).toContain('mutation-report-*');
  expect(verifyStep?.run).toContain('exit 1');
});

test('mutation shards publish distinct dashboard reports when configured', () => {
  const workflow = loadWorkflow(workflowPath);

  expect(workflow.jobs?.stryker?.env).toMatchObject({
    STRYKER_DASHBOARD_API_KEY: '${{ secrets.STRYKER_DASHBOARD_API_KEY }}',
    STRYKER_DASHBOARD_MODULE: '${{ matrix.name }}',
  });

  const appStrykerConfig = readFileSync(
    new URL('../../app/stryker.conf.mjs', import.meta.url),
    'utf8',
  );
  const uiStrykerConfigSource = readFileSync(
    new URL('../../ui/stryker.conf.mjs', import.meta.url),
    'utf8',
  );

  expect(appStrykerConfig).toContain("process.env.STRYKER_DASHBOARD_MODULE || 'app'");
  expect(uiStrykerConfigSource).toContain("process.env.STRYKER_DASHBOARD_MODULE || 'ui'");
});

test('mutation workflow slices cover the app and ui Stryker targets without overlap', () => {
  const workflow = loadWorkflow(workflowPath);
  const matrixEntries = workflow.jobs?.stryker?.strategy?.matrix?.include ?? [];

  const appEntries = matrixEntries.filter((entry) => entry.package === 'app');
  const uiEntries = matrixEntries.filter((entry) => entry.package === 'ui');

  const expectedAppFiles = expandMutatePatterns('../../app', expectedAppMutatePatterns);
  const expectedUiFiles = expandMutatePatterns('../../ui', uiStrykerConfig.mutate);

  const appCoverage = new Map<string, string[]>();
  for (const entry of appEntries) {
    const files = expandMutatePatterns('../../app', splitMutateEntry(entry));
    for (const file of files) {
      const owners = appCoverage.get(file) ?? [];
      owners.push(entry.name ?? 'unknown');
      appCoverage.set(file, owners);
    }
  }

  const uiCoverage = new Map<string, string[]>();
  for (const entry of uiEntries) {
    const files = expandMutatePatterns('../../ui', splitMutateEntry(entry));
    for (const file of files) {
      const owners = uiCoverage.get(file) ?? [];
      owners.push(entry.name ?? 'unknown');
      uiCoverage.set(file, owners);
    }
  }

  expect([...appCoverage.keys()].sort()).toStrictEqual(expectedAppFiles);
  expect([...uiCoverage.keys()].sort()).toStrictEqual(expectedUiFiles);

  const overlappingAppFiles = [...appCoverage.entries()].filter(([, owners]) => owners.length > 1);
  const overlappingUiFiles = [...uiCoverage.entries()].filter(([, owners]) => owners.length > 1);

  expect(overlappingAppFiles).toStrictEqual([]);
  expect(overlappingUiFiles).toStrictEqual([]);
});

test('mutation workflow takes targeted dispatch inputs that default to empty', () => {
  const workflow = loadWorkflow(workflowPath);
  const inputs = (
    workflow.on as unknown as {
      workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> };
    }
  ).workflow_dispatch?.inputs;

  for (const name of ['mutate', 'workspace']) {
    expect(inputs?.[name], `${name} input`).toMatchObject({
      required: false,
      type: 'string',
      default: '',
    });
  }
  expect(workflow.on?.schedule).toStrictEqual([{ cron: '15 6 1 * *' }]);
});

test('targeted run replaces the matrix only when mutate is set and runs on schedule otherwise', () => {
  const workflow = loadWorkflow(workflowPath);
  const matrixJob = workflow.jobs?.stryker as { if?: string };
  const targetedJob = workflow.jobs?.['stryker-targeted'] as {
    if?: string;
    name?: string;
    steps?: Array<Record<string, any>>;
  };
  const aggregateJob = workflow.jobs?.aggregate as { if?: string };

  // On schedule `inputs.mutate` is null, which equals '' in an Actions expression.
  expect(matrixJob.if).toBe("inputs.mutate == ''");
  expect(targetedJob.if).toBe("inputs.mutate != ''");
  expect(targetedJob.name).toBe('Quality: Stryker Targeted (${{ inputs.workspace }})');
  expect(aggregateJob.if).toBe("always() && inputs.mutate == ''");
  expect(workflow.jobs?.stryker?.strategy?.matrix?.include).toHaveLength(33);

  const steps = targetedJob.steps ?? [];
  const names = steps.map((step) => step.name);
  expect(names[0]).toBe('Harden Runner');
  expect(names[1]).toBe('Validate dispatch inputs');
  expect(names.indexOf('Validate dispatch inputs')).toBeLessThan(names.indexOf('Checkout'));
  expect(names.indexOf('Validate dispatch inputs')).toBeLessThan(
    names.indexOf('Run Stryker (targeted)'),
  );

  const runStep = steps.find((step) => step.name === 'Run Stryker (targeted)');
  expect(runStep?.run).toContain('./node_modules/.bin/stryker run --mutate "${TARGET_MUTATE}"');
  expect(runStep?.run).not.toContain('--incrementalFile');

  const upload = steps.find((step) => step.name === 'Upload mutation report');
  expect(upload?.if).toBe('always()');
  expect(upload?.with?.name).toContain('mutation-report-targeted-');
});

test('targeted run validates inputs and only passes them to run scripts through env', () => {
  const workflow = loadWorkflow(workflowPath);
  const targetedJob = workflow.jobs?.['stryker-targeted'] as {
    env?: Record<string, string>;
    steps?: Array<Record<string, any>>;
  };

  expect(targetedJob.env).toMatchObject({
    TARGET_WORKSPACE: '${{ inputs.workspace }}',
    TARGET_MUTATE: '${{ inputs.mutate }}',
  });

  const validate = targetedJob.steps?.find((step) => step.name === 'Validate dispatch inputs');
  expect(validate?.run).toContain(
    '"${TARGET_WORKSPACE}" != "app" && "${TARGET_WORKSPACE}" != "ui"',
  );
  expect(validate?.run).toContain("allowed='^[A-Za-z0-9/._*:,!-]+$'");
  expect(validate?.run).toContain('exit 1');

  for (const step of targetedJob.steps ?? []) {
    expect(String(step.run ?? ''), `${step.name} run script`).not.toMatch(/\$\{\{\s*inputs\./);
  }
  const install = targetedJob.steps?.find((step) => step.name === 'Install dependencies');
  expect(String(install?.with?.command)).not.toMatch(/\$\{\{\s*inputs\./);
  expect(String(install?.with?.command)).toContain('${{ env.TARGET_WORKSPACE }}');
});

test('mutation shards exclude *.test.helpers.ts files and never list one', () => {
  const workflow = loadWorkflow(workflowPath);
  const matrixEntries = workflow.jobs?.stryker?.strategy?.matrix?.include ?? [];

  for (const entry of matrixEntries) {
    const patterns = splitMutateEntry(entry);

    expect(patterns, `${entry.name} must exclude test helper files`).toContain(
      '!**/*.test.helpers.ts',
    );
    expect(
      patterns.filter(
        (pattern) => !pattern.startsWith('!') && pattern.endsWith('.test.helpers.ts'),
      ),
      `${entry.name} must not list a test helper file`,
    ).toStrictEqual([]);
  }
});

test('mutation shards give the dry run headroom and keep source-scanning guards out of the sandbox', () => {
  const appStrykerConfig = readFileSync(
    new URL('../../app/stryker.conf.mjs', import.meta.url),
    'utf8',
  );
  const uiStrykerVitestConfig = readFileSync(
    new URL('../../ui/stryker.vitest.config.ts', import.meta.url),
    'utf8',
  );

  expect(uiStrykerConfig.dryRunTimeoutMinutes).toBeGreaterThanOrEqual(20);
  expect(appStrykerConfig).toContain('dryRunTimeoutMinutes: 20');
  // The app shards run in worker threads, where process.umask() cannot be set.
  expect(appStrykerConfig).toContain("configFile: 'vitest.stryker.config.ts'");

  for (const guard of [
    'tests/coverage-contract.spec.ts',
    'tests/i18n/no-raw-text.spec.ts',
    'tests/i18n/used-keys-exist.spec.ts',
    'tests/architecture/toastGuard.spec.ts',
    'tests/architecture/eventStreamGuard.spec.ts',
    'tests/architecture/updateOperationGuard.spec.ts',
  ]) {
    expect(uiStrykerVitestConfig).toContain(`'${guard}'`);
  }
});

test('only the static-heavy shards skip static mutants, through env not inline expressions', () => {
  const workflow = loadWorkflow(workflowPath);
  const matrixEntries = (workflow.jobs?.stryker?.strategy?.matrix?.include ?? []) as Array<
    WorkflowMatrixEntry & { ignore_static?: boolean }
  >;

  expect(
    matrixEntries
      .filter((entry) => entry.ignore_static === true)
      .map((entry) => entry.name)
      .sort(),
  ).toStrictEqual(['app-ops-store-rest', 'ui-composables-go']);

  const runStep = workflow.jobs?.stryker?.steps?.find((step) => step.name === 'Run Stryker');
  expect(runStep?.env?.IGNORE_STATIC).toBe('${{ matrix.ignore_static || false }}');
  expect(runStep?.run).toContain('if [[ "${IGNORE_STATIC}" == "true" ]]; then');
  expect(runStep?.run).toContain('args+=(--ignoreStatic)');
  expect(runStep?.run).not.toContain('matrix.ignore_static');

  // The aggregator can only drop false static survivors if it knows the shard ignored
  // static mutants, so the policy rides in the uploaded artifact next to mutation.json.
  const stepNames = (workflow.jobs?.stryker?.steps ?? []).map((step) => step.name);
  const metaStep = workflow.jobs?.stryker?.steps?.find(
    (step) => step.name === 'Record static mutant policy',
  );
  expect(metaStep?.if).toBe('always()');
  expect(metaStep?.env?.IGNORE_STATIC).toBe('${{ matrix.ignore_static || false }}');
  expect(metaStep?.run).toContain('reports/mutation/shard-meta.json');
  expect(metaStep?.run).toContain('"ignoreStatic"');
  expect(metaStep?.run).not.toContain('matrix.ignore_static');
  expect(stepNames.indexOf('Record static mutant policy')).toBeGreaterThan(
    stepNames.indexOf('Run Stryker'),
  );
  expect(stepNames.indexOf('Record static mutant policy')).toBeLessThan(
    stepNames.indexOf('Upload mutation report'),
  );

  const aggregateRun = workflow.jobs?.aggregate?.steps?.find(
    (step) => step.name === 'Aggregate shard scores',
  )?.run;
  expect(aggregateRun).toContain('scripts/aggregate-stryker-score.mjs');

  const cacheStep = workflow.jobs?.stryker?.steps?.find(
    (step) => step.name === 'Restore Stryker incremental cache',
  );
  const policy = "${{ matrix.ignore_static && '-nostatic' || '' }}";
  expect(cacheStep?.with?.key).toContain(`\${{ matrix.name }}${policy}-`);
  for (const line of String(cacheStep?.with?.['restore-keys']).trim().split('\n')) {
    expect(line).toContain(`\${{ matrix.name }}${policy}-`);
  }

  // A restored baseline from before test helpers were excluded carries their mutants
  // forward, so it is pruned between the restore and the Stryker run.
  const pruneStep = workflow.jobs?.stryker?.steps?.find(
    (step) => step.name === 'Prune excluded files from the incremental baseline',
  );
  expect(pruneStep?.env?.INCREMENTAL_PATH).toBe(
    '${{ matrix.package }}/${{ matrix.incremental_file }}',
  );
  expect(pruneStep?.run).toContain('scripts/prune-stryker-incremental.mjs');
  expect(stepNames.indexOf('Prune excluded files from the incremental baseline')).toBeGreaterThan(
    stepNames.indexOf('Restore Stryker incremental cache'),
  );
  expect(stepNames.indexOf('Prune excluded files from the incremental baseline')).toBeLessThan(
    stepNames.indexOf('Run Stryker'),
  );
});
