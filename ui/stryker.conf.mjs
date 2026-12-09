const dashboardReporterEnabled = Boolean(process.env.STRYKER_DASHBOARD_API_KEY);
const dashboardModule = process.env.STRYKER_DASHBOARD_MODULE || 'ui';

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
const config = {
  // src/boot/i18n.ts uses import.meta.glob(), a Vite compile-time macro whose
  // argument must stay a string literal. Stryker instrumentation rewrites that
  // literal into a mutant switch, which breaks Vite's glob parser and fails
  // every test that imports the i18n bootstrap. Exclude it from mutation.
  // src/icons.ts and src/i18n/locales.ts are pure-data files (icon lookup
  // table and locale strings) whose string-literal mutants cause transitive
  // jsdom hangs in Vue tests and provide no logic-quality signal.
  mutate: [
    'src/**/*.ts',
    '!src/boot/i18n.ts',
    '!src/icons.ts',
    '!src/i18n/locales.ts',
    '!src/**/*.typecheck.ts',
    '!src/**/*.test.helpers.ts',
    '!src/**/*.d.ts',
    '!dist/**',
    '!coverage/**',
  ],
  testRunner: 'vitest',
  checkers: ['typescript'],
  tsconfigFile: 'tsconfig.json',
  // perTest: each mutant runs only the tests that cover it. 'off' (which
  // re-runs the whole jsdom suite per mutant) made a single UI slice take
  // ~8h and inflated the timeout rate. Stryker collects per-test coverage
  // via its own instrumentation — independent of the vitest coverage
  // provider — so this works inside the mutation sandbox.
  coverageAnalysis: 'perTest',
  // The whole jsdom suite runs once under instrumentation with per-test coverage. The 5 minute
  // default timed the initial run out on ui-shell-stores and ui-shell-app, so give every shard
  // the same headroom the app shards have.
  dryRunTimeoutMinutes: 20,
  reporters: [
    'clear-text',
    'progress',
    'html',
    'json',
    ...(dashboardReporterEnabled ? ['dashboard'] : []),
  ],
  htmlReporter: {
    fileName: 'reports/mutation/html/index.html',
  },
  jsonReporter: {
    fileName: 'reports/mutation/mutation.json',
  },
  ...(dashboardReporterEnabled
    ? {
        dashboard: {
          project: 'github.com/CodesWhat/drydock',
          module: dashboardModule,
          reportType: 'full',
        },
      }
    : {}),
  vitest: {
    configFile: 'stryker.vitest.config.ts',
    related: false,
  },
  incremental: true,
  thresholds: {
    high: 80,
    low: 70,
    break: 65,
  },
};

export default config;
