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
// none     no files in the workspace changed
// related  run `vitest related` on the workspace's changed files (tests that
//          import one) plus the tests that read repo-root files
// full     run the whole workspace suite without coverage (config or
//          dependency change, or the base could not be resolved)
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
  /^(package(-lock)?\.json|vitest\.[^/]+|vite\.config\.[^/]+|tsconfig[^/]*\.json|biome\.jsonc?|tests\/setup\.ts)$/u;

// Some app tests read repo-root files with fs instead of importing them, so
// vitest's module graph never links a root edit to them. Each root input maps
// to the app tests that guard it.
const ROOT_INPUT_TESTS = [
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
  { input: /^renovate\.json$/u, workspace: 'app', tests: ['renovate-config.test.ts'] },
];

// Vitest's default forceRerunTriggers (`**/package.json/**` and
// `**/{vitest,vite}.config.*/**`) match any changed file with one of these
// names at any depth, and one match makes `vitest related` run every test.
// Those files can't go through `vitest related`.
const RERUN_TRIGGER_NAME = /^(package\.json|(vitest|vite)\.config\..*)$/u;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/u;

function rootInputTests(file, workspace) {
  return ROOT_INPUT_TESTS.filter(
    (entry) => entry.workspace === workspace && entry.input.test(file),
  ).flatMap((entry) => entry.tests);
}

export function classifyChangedFiles(files) {
  const modes = Object.fromEntries(WORKSPACES.map((workspace) => [workspace, 'none']));
  for (const file of files) {
    for (const workspace of WORKSPACES) {
      if (modes[workspace] === 'none' && rootInputTests(file, workspace).length > 0) {
        modes[workspace] = 'related';
      }
    }
    for (const workspace of WORKSPACES) {
      const prefix = `${workspace}/`;
      if (!file.startsWith(prefix)) {
        continue;
      }
      const relative = file.slice(prefix.length);
      if (GLOBAL_WORKSPACE_FILES.test(relative)) {
        modes[workspace] = 'full';
      } else if (modes[workspace] === 'none') {
        modes[workspace] = 'related';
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

// The merge base and the files the branch changed since it. `files` is null
// when the push target can't be resolved.
export function resolveChange({ cwd, override = '' } = {}) {
  const target = resolveTargetRef({ cwd, override });
  const base = target ? tryGit(['merge-base', 'HEAD', target], cwd) : '';
  if (!base) {
    return { base: '', files: null };
  }
  const files = tryGit(['diff', '--name-only', '--no-renames', base, 'HEAD'], cwd)
    .split('\n')
    .filter(Boolean);
  return { base, files };
}

export function computeScope({ cwd, override = '' } = {}) {
  const { base, files } = resolveChange({ cwd, override });
  if (files === null) {
    return { base: '', app: 'full', ui: 'full' };
  }
  return { base, ...classifyChangedFiles(files) };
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
    for (const test of rootInputTests(file, workspace)) {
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
