#!/usr/bin/env node
// Decides which workspaces the pre-push test step has to exercise.
//
// Full suites with 100% coverage thresholds run in CI (ci-verify.yml
// test-app / test-ui), so the local hook only runs tests related to what the
// branch changed. This script resolves the base to diff against and prints one
// `key=value` line per field:
//
//   base=<sha>      merge base with the push target, empty when unresolved
//   app=<mode>      none | related | full
//   ui=<mode>       none | related | full
//
// none     no files in the workspace changed, or only its package.json /
//          package-lock.json (CI runs the full suites on those)
// related  run `vitest related` on the workspace's changed files (tests that
//          import one) plus the guard tests that read the changed files with fs
//          plus the always-run repo-wide guards (ALWAYS_GUARDS)
// full     run the whole workspace suite without coverage (test config
//          change, a deleted or renamed source file whose
//          importers `vitest related` can't find, or the base could not be
//          resolved)
//
// `--files <workspace>` prints the related-mode plan instead, one
// `related <path>` or `run <path>` line per file, paths relative to the
// workspace. `related` files go to `vitest related`; `run` files are test files
// that `vitest run` has to name directly (see planWorkspaceTests).
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORKSPACES = ['app', 'ui'];

// Files at the workspace root that change how every test runs. Vitest's
// module graph does not see these, so a change forces the whole suite.
// tests/setup.ts is the ui vitest setup file, which vitest treats as a rerun
// trigger for every test.
const GLOBAL_WORKSPACE_FILES =
  /^(vitest\.[^/]+|vite\.config\.[^/]+|tsconfig[^/]*\.json|biome\.jsonc?|tests\/setup\.ts)$/u;

// Dependency manifests say nothing about which tests a branch touches, and a
// lockfile bump would otherwise run both full suites on the Mac. They add
// nothing to the mode: a manifest-only change is `none` and CI's ci-verify runs
// the full suites against the new tree.
const DEPENDENCY_MANIFEST = /^package(-lock)?\.json$/u;

// Static guard tests read files with fs (a repo-root file, a source tree, a
// locale catalog) instead of importing them, so vitest's module graph never
// links an edit to them and `vitest related` skips them. Each entry names the
// tests that guard an input. `input` is matched against the repo-relative path
// of every changed file, `tests` are relative to `workspace` and may be a
// directory (vitest filters match by substring). A new guard test that reads
// files with fs needs an entry here. The test file checks every path exists.
const UI_SRC_CODE = /^ui\/src\/(?!locales\/).+\.(vue|ts|css)$/u;
const UI_LOCALES = /^ui\/src\/locales\//u;
const APP_SOURCE = /^app\/(?!.*\.test\.ts$).+\.ts$/u;

export const GUARDED_INPUTS = [
  // repo-root files read by app tests
  {
    input: /^(Dockerfile|Docker\.entrypoint\.sh)$/u,
    workspace: 'app',
    tests: ['configuration/dockerfile-defaults.test.ts'],
  },
  {
    input: /^drydock\.example\.yml$/u,
    workspace: 'app',
    tests: ['configuration/config-cli.test.ts', 'configuration/file/example.test.ts'],
  },
  {
    input: /^content\/docs\/current\/configuration\/config-file\/index\.mdx$/u,
    workspace: 'app',
    tests: ['configuration/file/example.test.ts'],
  },
  { input: /^renovate\.json$/u, workspace: 'app', tests: ['renovate-config.test.ts'] },
  { input: /^healthcheck\.c$/u, workspace: 'app', tests: ['healthcheck.binary.test.ts'] },
  // app source scanned by app tests
  { input: APP_SOURCE, workspace: 'app', tests: ['configuration/index.test.ts'] },
  {
    input: /^app\/(registries|triggers|watchers|authentications)\/providers\//u,
    workspace: 'app',
    tests: ['registry/provider-tests.test.ts'],
  },
  {
    input: /^app\/api\/.+\.ts$/u,
    workspace: 'app',
    tests: ['api/error-response-consistency.test.ts'],
  },
  { input: /^app\/agent\/.+\.ts$/u, workspace: 'app', tests: ['approvals/reconcile.test.ts'] },
  {
    input: /^app\/watchers\/providers\/docker\/Docker\.ts$/u,
    workspace: 'app',
    tests: ['watchers/providers/docker/Docker.structure.test.ts'],
  },
  // ui source read by an app test
  {
    input: /^ui\/src\/preferences\/index\.ts$/u,
    workspace: 'app',
    tests: ['api/preferences.test.ts'],
  },
  // files outside ui read by ui tests
  {
    input: /^(crowdin\.yml|\.github\/workflows\/i18n-crowdin\.yml)$/u,
    workspace: 'ui',
    tests: ['tests/boot/crowdin-config.spec.ts'],
  },
  {
    input: /^apps\/demo\/public\/mockServiceWorker\.js$/u,
    workspace: 'ui',
    tests: ['tests/security/mockServiceWorker-origin-check.spec.ts'],
  },
  {
    input: /^app\/triggers\/providers\/trigger-threshold\.ts$/u,
    workspace: 'ui',
    tests: ['tests/services/notification-editor.spec.ts'],
  },
  // ui source and assets scanned by ui tests
  { input: UI_LOCALES, workspace: 'ui', tests: ['tests/i18n/'] },
  {
    input: UI_SRC_CODE,
    workspace: 'ui',
    tests: [
      'tests/i18n/no-raw-text.spec.ts',
      'tests/i18n/used-keys-exist.spec.ts',
      'tests/architecture/',
      'tests/components/ButtonStandard.spec.ts',
      'tests/components/ComponentImports.spec.ts',
      'tests/components/DataTableColumnSizingStandard.spec.ts',
      'tests/components/StatusPresentationStandard.spec.ts',
      'tests/components/TypographyStandard.spec.ts',
      'tests/layouts/rtl-logical-classes.spec.ts',
      'tests/theme/',
      'tests/style.spec.ts',
    ],
  },
  {
    input: /^ui\/src\/(icons\.ts|boot\/icon-bundle\.json)$/u,
    workspace: 'ui',
    tests: ['tests/boot/icon-bundle.spec.ts'],
  },
  { input: /^ui\/index\.html$/u, workspace: 'ui', tests: ['tests/config/index-html.spec.ts'] },
];

// Repo-wide guard specs: they walk or count a whole source tree, so any change
// in the workspace can break one, and no input pattern above can say which.
// Whenever a workspace runs in `related` mode with at least one testable
// change, these run too. Paths are relative to the workspace. All of them take
// about a second each, so running the lot adds a few seconds to a push.
//
// Why: on 2026-12-15 back-channel logout landed 5 uncoded JSON error replies on
// integrate. `vitest related` never selected app/api/error-code-coverage.test.ts
// because it reads the route files with fs instead of importing them, and only
// a full run caught it. A new spec that scans the tree needs an entry here. The
// test file checks every path exists and that no unlisted spec scans a tree.
export const ALWAYS_GUARDS = {
  app: [
    'api/audit-coverage.test.ts',
    'api/error-code-coverage.test.ts',
    'api/error-response-consistency.test.ts',
    'configuration/index.test.ts',
    'registry/provider-tests.test.ts',
    'watchers/providers/docker/Docker.structure.test.ts',
    'watchers/providers/docker/docker-api-surface.test.ts',
  ],
  ui: [
    'tests/architecture/',
    'tests/boot/icon-names.spec.ts',
    'tests/components/ButtonStandard.spec.ts',
    'tests/components/ComponentImports.spec.ts',
    'tests/components/DataTableColumnSizingStandard.spec.ts',
    'tests/components/StatusPresentationStandard.spec.ts',
    'tests/components/TypographyStandard.spec.ts',
    'tests/i18n/key-parity.spec.ts',
    'tests/i18n/locales.spec.ts',
    'tests/i18n/no-raw-text.spec.ts',
    'tests/i18n/placeholder-parity.spec.ts',
    'tests/i18n/used-keys-exist.spec.ts',
    'tests/layouts/rtl-logical-classes.spec.ts',
    'tests/style.spec.ts',
  ],
};

// Vitest's default forceRerunTriggers (`**/package.json/**` and
// `**/{vitest,vite}.config.*/**`) match any changed file with one of these
// names at any depth, and one match makes `vitest related` run every test.
// Those files can't go through `vitest related`.
const RERUN_TRIGGER_NAME = /^(package\.json|(vitest|vite)\.config\..*)$/u;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/u;

function guardTests(file, workspace) {
  return GUARDED_INPUTS.filter(
    (entry) => entry.workspace === workspace && entry.input.test(file),
  ).flatMap((entry) => entry.tests);
}

// `deleted` is the subset of the diff whose path no longer exists (a rename
// is the old path deleted plus the new one added). Vitest only follows an
// import that resolves to an existing file, so no test's graph links to a
// removed module and `vitest related` silently skips its stale importers.
// Removing a non-test file from a workspace therefore runs the whole
// workspace. Removing a test file leaves nothing behind that imports it.
export function classifyChangedFiles(files, deleted = []) {
  const modes = Object.fromEntries(WORKSPACES.map((workspace) => [workspace, 'none']));
  for (const file of files) {
    for (const workspace of WORKSPACES) {
      if (modes[workspace] === 'none' && guardTests(file, workspace).length > 0) {
        modes[workspace] = 'related';
      }
    }
    for (const workspace of WORKSPACES) {
      const prefix = `${workspace}/`;
      if (!file.startsWith(prefix)) {
        continue;
      }
      const relative = file.slice(prefix.length);
      if (DEPENDENCY_MANIFEST.test(relative)) {
        continue;
      }
      if (GLOBAL_WORKSPACE_FILES.test(relative)) {
        modes[workspace] = 'full';
      } else if (modes[workspace] === 'none') {
        modes[workspace] = 'related';
      }
    }
  }
  for (const file of deleted) {
    for (const workspace of WORKSPACES) {
      if (file.startsWith(`${workspace}/`) && !TEST_FILE.test(file)) {
        modes[workspace] = 'full';
      }
    }
  }
  return modes;
}

function tryGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function commitExists(ref, cwd) {
  return tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd) !== '';
}

// The branch a push is aimed at: an explicit override, else the upstream when
// it is a long-lived line, else the newest origin/dev/vX.Y, else origin/main.
export function resolveTargetRef({ cwd, override = '' } = {}) {
  if (override) {
    return commitExists(override, cwd) ? override : '';
  }
  const upstream = tryGit(
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    cwd,
  );
  if (/^[^/]+\/(dev\/v[\d.]+|main)$/u.test(upstream)) {
    return upstream;
  }
  const devLines = tryGit(
    ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/dev/'],
    cwd,
  )
    .split('\n')
    .filter((ref) => /^origin\/dev\/v[\d.]+$/u.test(ref))
    .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }));
  if (devLines.length > 0) {
    return devLines.at(-1);
  }
  return commitExists('origin/main', cwd) ? 'origin/main' : '';
}

// The merge base, the files the branch changed since it and the subset of
// those that no longer exist. `files` is null when the push target can't be
// resolved.
export function resolveChange({ cwd, override = '' } = {}) {
  const target = resolveTargetRef({ cwd, override });
  const base = target ? tryGit(['merge-base', 'HEAD', target], cwd) : '';
  if (!base) {
    return { base: '', files: null, deleted: [] };
  }
  const diffNames = (...extra) =>
    tryGit(['diff', '--name-only', '--no-renames', ...extra, base, 'HEAD'], cwd)
      .split('\n')
      .filter(Boolean);
  return { base, files: diffNames(), deleted: diffNames('--diff-filter=D') };
}

export function computeScope({ cwd, override = '' } = {}) {
  const { base, files, deleted } = resolveChange({ cwd, override });
  if (files === null) {
    return { base: '', app: 'full', ui: 'full' };
  }
  return { base, ...classifyChangedFiles(files, deleted) };
}

// What to hand vitest for a workspace in `related` mode, paths relative to the
// workspace. `related` is the changed files for `vitest related`. `run` is the
// test files `vitest run` must name directly: the tests behind a changed
// repo-root file, and changed test files whose name matches a rerun trigger
// (only those that still exist). Non-test files named like a trigger, such as
// a nested package.json, are dropped: they would only force the whole suite.
export function planWorkspaceTests(files, workspace, { cwd = process.cwd() } = {}) {
  const prefix = `${workspace}/`;
  const related = new Set();
  const run = new Set();
  for (const file of files) {
    for (const test of guardTests(file, workspace)) {
      run.add(test);
    }
    if (!file.startsWith(prefix)) {
      continue;
    }
    const relative = file.slice(prefix.length);
    if (!RERUN_TRIGGER_NAME.test(relative.split('/').at(-1))) {
      related.add(relative);
    } else if (TEST_FILE.test(relative)) {
      run.add(relative);
    }
  }
  if (related.size > 0 || run.size > 0) {
    for (const guard of ALWAYS_GUARDS[workspace] ?? []) {
      run.add(guard);
    }
  }
  return {
    related: [...related],
    run: [...run].filter((file) => existsSync(join(cwd, workspace, file))),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const override = process.env.DD_PREPUSH_BASE_REF ?? '';
  const filesFlag = process.argv.indexOf('--files');
  if (filesFlag === -1) {
    for (const [key, value] of Object.entries(computeScope({ override }))) {
      console.log(`${key}=${value}`);
    }
  } else {
    const workspace = process.argv[filesFlag + 1];
    const { files } = resolveChange({ override });
    const plan = planWorkspaceTests(files ?? [], workspace);
    for (const file of plan.related) {
      console.log(`related ${file}`);
    }
    for (const file of plan.run) {
      console.log(`run ${file}`);
    }
  }
}
