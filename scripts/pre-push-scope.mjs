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
// related  run `vitest --changed <base>` (tests that import a changed file)
// full     run the whole workspace suite without coverage (config or
//          dependency change, or the base could not be resolved)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const WORKSPACES = ['app', 'ui'];

// Files at the workspace root that change how every test runs. Vitest's
// module graph does not see these, so a change forces the whole suite.
const GLOBAL_WORKSPACE_FILES =
  /^(package(-lock)?\.json|vitest\.[^/]+|vite\.config\.[^/]+|tsconfig[^/]*\.json|biome\.jsonc?)$/u;

export function classifyChangedFiles(files) {
  const modes = Object.fromEntries(WORKSPACES.map((workspace) => [workspace, 'none']));
  for (const file of files) {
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

export function computeScope({ cwd, override = '' } = {}) {
  const fallback = { base: '', app: 'full', ui: 'full' };
  const target = resolveTargetRef({ cwd, override });
  if (!target) {
    return fallback;
  }
  const base = tryGit(['merge-base', 'HEAD', target], cwd);
  if (!base) {
    return fallback;
  }
  const files = tryGit(['diff', '--name-only', '--no-renames', base, 'HEAD'], cwd)
    .split('\n')
    .filter(Boolean);
  return { base, ...classifyChangedFiles(files) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scope = computeScope({ override: process.env.DD_PREPUSH_BASE_REF ?? '' });
  for (const [key, value] of Object.entries(scope)) {
    console.log(`${key}=${value}`);
  }
}
