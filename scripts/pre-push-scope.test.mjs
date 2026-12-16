import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  ALWAYS_GUARDS,
  classifyChangedFiles,
  computeScope,
  GUARDED_INPUTS,
  planWorkspaceTests,
} from './pre-push-scope.mjs';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptsDir, '..');

// Git exports GIT_DIR, GIT_INDEX_FILE and friends while a hook runs. Left in
// place, the throwaway repos below would write into the real checkout.
// DD_PREPUSH_BASE_REF set for the real push would point the throwaway repos at
// a commit they don't have and turn every scope into a full run.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_') || name === 'DD_PREPUSH_BASE_REF') {
    delete process.env[name];
  }
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

// A repo whose origin/dev/v1.9 ref points at one base commit, with a feature
// branch checked out on top of it.
function createRepo(t, { targetRefs = ['origin/dev/v1.9'] } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'drydock-pre-push-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'user.name', 'Test');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(cwd, 'app'));
  mkdirSync(join(cwd, 'ui'));
  writeFileSync(join(cwd, 'app/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(cwd, 'ui/b.ts'), 'export const b = 1;\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'base');
  for (const ref of targetRefs) {
    git(cwd, 'update-ref', `refs/remotes/${ref}`, 'HEAD');
  }
  git(cwd, 'switch', '-q', '-c', 'feat/x');
  return cwd;
}

function commitFile(cwd, path, content = 'changed\n') {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), content);
  git(cwd, 'add', path);
  git(cwd, 'commit', '-q', '-m', `edit ${path}`);
}

test('classifyChangedFiles marks only workspaces that changed', () => {
  assert.deepEqual(classifyChangedFiles([]), { app: 'none', ui: 'none' });
  assert.deepEqual(classifyChangedFiles(['app/api/x.ts', 'README.md', 'scripts/y.mjs']), {
    app: 'related',
    ui: 'none',
  });
  assert.deepEqual(classifyChangedFiles(['ui/src/Foo.vue']), { app: 'none', ui: 'related' });
  assert.deepEqual(classifyChangedFiles(['app/x.ts', 'ui/src/Foo.vue']), {
    app: 'related',
    ui: 'related',
  });
});

test('classifyChangedFiles runs the whole workspace for test config changes', () => {
  for (const file of [
    'vitest.config.ts',
    'vitest.coverage-provider.ts',
    'vite.config.ts',
    'tsconfig.json',
    'tsconfig.build.json',
    'biome.json',
  ]) {
    assert.equal(classifyChangedFiles([`app/${file}`]).app, 'full', file);
    assert.equal(classifyChangedFiles([`ui/${file}`]).ui, 'full', file);
  }
  // full wins over related regardless of order.
  assert.equal(classifyChangedFiles(['app/x.ts', 'app/vitest.config.ts']).app, 'full');
  assert.equal(classifyChangedFiles(['app/vitest.config.ts', 'app/x.ts']).app, 'full');
  // Nested files with a config-like name are ordinary source.
  assert.equal(classifyChangedFiles(['app/sub/package.json']).app, 'related');
  // A workspace-looking prefix is not a workspace.
  assert.deepEqual(classifyChangedFiles(['application/x.ts', 'uix/y.ts']), {
    app: 'none',
    ui: 'none',
  });
});

test('classifyChangedFiles leaves dependency manifests to CI', () => {
  for (const workspace of ['app', 'ui']) {
    const other = workspace === 'app' ? 'ui' : 'app';
    for (const manifest of ['package.json', 'package-lock.json']) {
      const expected = { app: 'none', ui: 'none' };
      assert.deepEqual(classifyChangedFiles([`${workspace}/${manifest}`]), expected, manifest);
    }
    assert.deepEqual(
      classifyChangedFiles([`${workspace}/package.json`, `${workspace}/package-lock.json`]),
      { app: 'none', ui: 'none' },
    );
    // A source file beside the lockfile is an ordinary related run.
    assert.equal(
      classifyChangedFiles([`${workspace}/package-lock.json`, `${workspace}/x.ts`])[workspace],
      'related',
    );
    assert.equal(
      classifyChangedFiles([`${workspace}/package-lock.json`, `${workspace}/vitest.config.ts`])[
        workspace
      ],
      'full',
    );
    assert.equal(classifyChangedFiles([`${workspace}/package-lock.json`])[other], 'none');
  }
});

test('classifyChangedFiles maps repo-root files that app tests read to the app workspace', () => {
  for (const file of [
    'Dockerfile',
    'Docker.entrypoint.sh',
    'drydock.example.yml',
    'renovate.json',
  ]) {
    assert.deepEqual(classifyChangedFiles([file]), { app: 'related', ui: 'none' }, file);
  }
  // Root inputs never downgrade a full run.
  assert.equal(classifyChangedFiles(['Dockerfile', 'app/vitest.config.ts']).app, 'full');
  assert.equal(classifyChangedFiles(['app/vitest.config.ts', 'Dockerfile']).app, 'full');
  // The ui vitest setup file is a rerun trigger for every test.
  assert.equal(classifyChangedFiles(['ui/tests/setup.ts']).ui, 'full');
});

test('classifyChangedFiles runs the whole workspace when a non-test file is deleted', () => {
  // vitest related can't find the importers of a module that no longer exists.
  assert.deepEqual(classifyChangedFiles(['app/tag/index.ts'], ['app/tag/index.ts']), {
    app: 'full',
    ui: 'none',
  });
  assert.equal(classifyChangedFiles(['ui/src/old.vue'], ['ui/src/old.vue']).ui, 'full');
  // Only the workspace that lost the file runs everything.
  assert.deepEqual(classifyChangedFiles(['ui/src/x.ts', 'app/a.ts'], ['app/a.ts']), {
    app: 'full',
    ui: 'related',
  });
  // A deleted test file has no importers, and files outside a workspace don't count.
  assert.equal(classifyChangedFiles(['app/a.test.ts'], ['app/a.test.ts']).app, 'related');
  assert.equal(classifyChangedFiles(['ui/tests/x.spec.ts'], ['ui/tests/x.spec.ts']).ui, 'related');
  assert.deepEqual(classifyChangedFiles(['scripts/y.mjs'], ['scripts/y.mjs']), {
    app: 'none',
    ui: 'none',
  });
});

test('classifyChangedFiles maps files that guard tests read outside the module graph', () => {
  assert.deepEqual(classifyChangedFiles(['healthcheck.c']), { app: 'related', ui: 'none' });
  assert.deepEqual(
    classifyChangedFiles(['content/docs/current/configuration/config-file/index.mdx']),
    { app: 'related', ui: 'none' },
  );
  for (const file of ['crowdin.yml', '.github/workflows/i18n-crowdin.yml', 'ui/index.html']) {
    assert.deepEqual(classifyChangedFiles([file]), { app: 'none', ui: 'related' }, file);
  }
  assert.deepEqual(classifyChangedFiles(['ui/src/preferences/index.ts']), {
    app: 'related',
    ui: 'related',
  });
});

test('planWorkspaceTests names the guard tests behind a changed source file', () => {
  const plan = (file, workspace) =>
    planWorkspaceTests([file], workspace, { cwd: join(import.meta.dirname, '..') }).run;
  // The always-run guards follow the input-specific ones.
  const withAlways = (workspace, inputGuards) => [
    ...new Set([...inputGuards, ...ALWAYS_GUARDS[workspace]]),
  ];
  assert.deepEqual(plan('healthcheck.c', 'app'), withAlways('app', ['healthcheck.binary.test.ts']));
  assert.deepEqual(
    plan('app/api/container.ts', 'app'),
    withAlways('app', ['configuration/index.test.ts', 'api/error-response-consistency.test.ts']),
  );
  assert.deepEqual(
    plan('crowdin.yml', 'ui'),
    withAlways('ui', ['tests/boot/crowdin-config.spec.ts']),
  );
  assert.deepEqual(plan('ui/src/locales/fr/common.json', 'ui'), withAlways('ui', ['tests/i18n/']));
  assert.ok(plan('ui/src/components/Foo.vue', 'ui').includes('tests/i18n/no-raw-text.spec.ts'));
  assert.deepEqual(plan('ui/src/locales/fr/common.json', 'app'), []);
});

test('every guard test named in GUARDED_INPUTS exists', () => {
  for (const { workspace, tests } of GUARDED_INPUTS) {
    for (const guard of tests) {
      assert.ok(
        existsSync(join(import.meta.dirname, '..', workspace, guard)),
        `${workspace}/${guard}`,
      );
    }
  }
});

test('every ALWAYS_GUARDS entry exists', () => {
  for (const [workspace, guards] of Object.entries(ALWAYS_GUARDS)) {
    for (const guard of guards) {
      assert.ok(existsSync(join(repoRoot, workspace, guard)), `${workspace}/${guard}`);
    }
  }
});

// Heuristic for a new unlisted guard: a spec that walks a directory with fs and
// reads files from the walk. Specs that only read one named file are not guards.
// Guards already tied to an input in GUARDED_INPUTS are skipped.
test('every spec that walks a source tree is a listed guard', () => {
  const listed = new Set([
    ...Object.entries(ALWAYS_GUARDS).flatMap(([workspace, guards]) =>
      guards.map((guard) => `${workspace}/${guard}`),
    ),
    ...GUARDED_INPUTS.flatMap(({ workspace, tests }) =>
      tests.map((guard) => `${workspace}/${guard}`),
    ),
  ]);
  const isListed = (file) =>
    [...listed].some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
  const specs = execFileSync('git', ['ls-files', 'app/*.test.ts', 'ui/tests/*.spec.ts'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  const walkers = specs.filter((file) => {
    const source = readFileSync(join(repoRoot, file), 'utf8');
    const walks = /\bglobSync\(|\breaddirSync\([^)]*(?:withFileTypes|recursive)/u.test(source);
    const readsFiles = /\breadFileSync\(/u.test(source);
    // Specs that build their own temp fixtures or mock fs walk those, not the tree.
    const fixtures = /mkdtemp|tmpdir\(|vi\.(?:spyOn|mock)\([^)]*(?:readdirSync|readFileSync)/u.test(
      source,
    );
    return walks && readsFiles && !fixtures;
  });
  assert.deepEqual(
    walkers.filter((file) => !isListed(file)),
    [],
    'a spec that walks a tree with fs must be added to ALWAYS_GUARDS (or GUARDED_INPUTS)',
  );
});

test('planWorkspaceTests adds the always-run guards to any workspace with a testable change', (t) => {
  const cwd = createRepo(t);
  for (const [workspace, guards] of Object.entries(ALWAYS_GUARDS)) {
    for (const guard of guards.filter((entry) => !entry.endsWith('/'))) {
      mkdirSync(dirname(join(cwd, workspace, guard)), { recursive: true });
      writeFileSync(join(cwd, workspace, guard), '');
    }
  }
  const appPlan = planWorkspaceTests(['app/api/x.ts'], 'app', { cwd });
  assert.deepEqual(appPlan.related, ['api/x.ts']);
  assert.ok(appPlan.run.includes('api/error-code-coverage.test.ts'));
  const uiPlan = planWorkspaceTests(['ui/src/Foo.vue'], 'ui', { cwd });
  assert.ok(uiPlan.run.includes('tests/i18n/key-parity.spec.ts'));
  assert.deepEqual(planWorkspaceTests(['README.md'], 'app', { cwd }), { related: [], run: [] });
  assert.deepEqual(planWorkspaceTests(['app/package.json'], 'app', { cwd }), {
    related: [],
    run: [],
  });
});

test('planWorkspaceTests keeps other workspaces and rerun-trigger names out of vitest related', (t) => {
  const cwd = createRepo(t);
  mkdirSync(join(cwd, 'app/configuration'), { recursive: true });
  writeFileSync(join(cwd, 'app/configuration/dockerfile-defaults.test.ts'), '');
  writeFileSync(join(cwd, 'app/vitest.config.test.ts'), '');
  const plan = planWorkspaceTests(
    [
      'app/tag/index.ts',
      'package.json',
      'apps/web/package.json',
      'ui/src/x.ts',
      'app/sub/package.json',
      'app/vitest.config.test.ts',
      'app/deleted.test.ts',
      'Dockerfile',
    ],
    'app',
    { cwd },
  );
  // A deleted file stays in `related` (it matches no importer) but can't be named to `run`.
  assert.deepEqual(plan.related, ['tag/index.ts', 'deleted.test.ts']);
  assert.deepEqual(plan.run.sort(), [
    'configuration/dockerfile-defaults.test.ts',
    'vitest.config.test.ts',
  ]);
});

test('computeScope diffs against the merge base with the upstream dev line', (t) => {
  const cwd = createRepo(t);
  const base = git(cwd, 'rev-parse', 'origin/dev/v1.9');
  commitFile(cwd, 'app/a.ts');
  commitFile(cwd, 'README.md');
  assert.deepEqual(computeScope({ cwd }), { base, app: 'related', ui: 'none' });
});

test('computeScope runs the whole workspace after a delete or rename', (t) => {
  const cwd = createRepo(t);
  commitFile(cwd, 'ui/c.ts');
  git(cwd, 'rm', '-q', 'app/a.ts');
  git(cwd, 'commit', '-q', '-m', 'drop a');
  assert.deepEqual(computeScope({ cwd }), {
    base: git(cwd, 'rev-parse', 'origin/dev/v1.9'),
    app: 'full',
    ui: 'related',
  });
  git(cwd, 'mv', 'ui/b.ts', 'ui/b2.ts');
  git(cwd, 'commit', '-q', '-m', 'rename b');
  assert.equal(computeScope({ cwd }).ui, 'full');
});

test('computeScope picks the newest origin/dev line when there is no upstream', (t) => {
  const cwd = createRepo(t, { targetRefs: ['origin/dev/v1.9', 'origin/dev/v1.10', 'origin/main'] });
  commitFile(cwd, 'ui/b.ts');
  const scope = computeScope({ cwd });
  assert.equal(scope.base, git(cwd, 'rev-parse', 'origin/dev/v1.10'));
  assert.equal(scope.ui, 'related');
  assert.equal(scope.app, 'none');
});

test('computeScope falls back to origin/main when no dev line exists', (t) => {
  const cwd = createRepo(t, { targetRefs: ['origin/main'] });
  commitFile(cwd, 'app/vitest.config.ts', '{}\n');
  assert.deepEqual(computeScope({ cwd }), {
    base: git(cwd, 'rev-parse', 'origin/main'),
    app: 'full',
    ui: 'none',
  });
});

test('computeScope honors an explicit base ref override', (t) => {
  const cwd = createRepo(t, { targetRefs: ['origin/dev/v1.9'] });
  commitFile(cwd, 'app/a.ts');
  const midpoint = git(cwd, 'rev-parse', 'HEAD');
  commitFile(cwd, 'ui/b.ts');
  assert.deepEqual(computeScope({ cwd, override: midpoint }), {
    base: midpoint,
    app: 'none',
    ui: 'related',
  });
});

test('computeScope runs everything when the push target cannot be resolved', (t) => {
  const cwd = createRepo(t, { targetRefs: [] });
  commitFile(cwd, 'README.md');
  assert.deepEqual(computeScope({ cwd }), { base: '', app: 'full', ui: 'full' });
  assert.deepEqual(computeScope({ cwd, override: 'origin/nope' }), {
    base: '',
    app: 'full',
    ui: 'full',
  });
});

// Runs scripts/pre-push-tests.sh in a throwaway repo with a fake npx on PATH
// that records the vitest arguments and the workspace it ran in.
function runTestsGate(cwd, { failIn = '' } = {}) {
  const gateScripts = join(cwd, 'scripts');
  mkdirSync(gateScripts, { recursive: true });
  for (const file of ['pre-push-scope.mjs', 'pre-push-tests.sh']) {
    copyFileSync(join(scriptsDir, file), join(gateScripts, file));
  }
  const bin = join(cwd, '.fake-bin');
  mkdirSync(bin);
  const record = join(cwd, 'npx-calls.log');
  writeFileSync(
    join(bin, 'npx'),
    `#!/bin/sh\nprintf '%s: %s\\n' "$(basename "$PWD")" "$*" >> "${record}"\n[ "$(basename "$PWD")" = "$DD_FAKE_FAIL_IN" ] && exit 1\nexit 0\n`,
  );
  chmodSync(join(bin, 'npx'), 0o755);
  const result = spawnSync('bash', ['scripts/pre-push-tests.sh'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DD_FAKE_FAIL_IN: failIn },
  });
  let calls = [];
  try {
    calls = readFileSync(record, 'utf8').trim().split('\n');
  } catch {
    calls = [];
  }
  return { ...result, calls };
}

test('the tests gate runs vitest related only in touched workspaces, without coverage', (t) => {
  const cwd = createRepo(t);
  commitFile(cwd, 'ui/b.ts');
  const result = runTestsGate(cwd);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(result.calls, [
    'ui: vitest related b.ts --run --passWithNoTests --maxWorkers=1 --reporter=dot',
  ]);
  assert.match(result.stdout, /app: no changes, tests skipped/u);
  assert.doesNotMatch(result.calls.join('\n'), /coverage/u);
});

test('the tests gate ignores package.json changes outside the workspace', (t) => {
  const cwd = createRepo(t);
  commitFile(cwd, 'app/a.ts');
  commitFile(cwd, 'package.json', '{}\n');
  commitFile(cwd, 'apps/web/package.json', '{}\n');
  const result = runTestsGate(cwd);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(result.calls, [
    'app: vitest related a.ts --run --passWithNoTests --maxWorkers=1 --reporter=dot',
  ]);
  assert.doesNotMatch(result.calls.join('\n'), /--changed/u);
});

test('the tests gate runs the app tests that read a changed repo-root file', (t) => {
  const cwd = createRepo(t);
  mkdirSync(join(cwd, 'app'), { recursive: true });
  writeFileSync(join(cwd, 'app/renovate-config.test.ts'), '');
  git(cwd, 'add', 'app/renovate-config.test.ts');
  git(cwd, 'commit', '-q', '-m', 'add test');
  git(cwd, 'update-ref', 'refs/remotes/origin/dev/v1.9', 'HEAD');
  commitFile(cwd, 'renovate.json', '{}\n');
  const result = runTestsGate(cwd);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(result.calls, [
    'app: vitest run renovate-config.test.ts --passWithNoTests --maxWorkers=1 --reporter=dot',
  ]);
});

test('the tests gate runs a whole workspace suite for config changes and skips when nothing changed', (t) => {
  const cwd = createRepo(t);
  commitFile(cwd, 'app/vitest.config.ts');
  const changed = runTestsGate(cwd);
  assert.equal(changed.status, 0, changed.stderr + changed.stdout);
  assert.deepEqual(changed.calls, ['app: vitest run --maxWorkers=1 --reporter=dot']);

  const untouched = createRepo(t);
  commitFile(untouched, 'README.md');
  const skipped = runTestsGate(untouched);
  assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
  assert.deepEqual(skipped.calls, []);
});

test('the tests gate fails the push when a related suite fails', (t) => {
  const cwd = createRepo(t);
  commitFile(cwd, 'app/a.ts');
  commitFile(cwd, 'ui/b.ts');
  const result = runTestsGate(cwd, { failIn: 'app' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /Tests failed in: app/u);
  // ui still runs so one push reports every failing workspace.
  assert.equal(result.calls.length, 2);
});

test('pre-push runs scoped tests while CI keeps the full coverage suites', () => {
  const lefthook = parse(readFileSync(join(repoRoot, 'lefthook.yml'), 'utf8'));
  const prePush = lefthook['pre-push'].commands;
  assert.equal(prePush.tests.run, './scripts/pre-push-tests.sh');
  assert.equal(prePush.coverage, undefined);
  for (const command of Object.values(prePush)) {
    assert.doesNotMatch(command.run, /pre-push-coverage\.sh/u);
  }
  // The static steps stay in the hook.
  for (const step of ['biome', 'knip', 'typecheck-ui', 'workflow-tests', 'scripts-test']) {
    assert.ok(prePush[step], `${step} must stay in pre-push`);
  }

  // The required "Quality: Test & Coverage" aggregate still needs the shards,
  // and the shards run the full suites with coverage on every PR to main or dev/**
  // and every push to main.
  const workflow = parse(readFileSync(join(repoRoot, '.github/workflows/ci-verify.yml'), 'utf8'));
  assert.deepEqual(workflow.jobs.test.needs, ['test-repo', 'test-app', 'test-ui']);
  assert.equal(workflow.jobs.test.name, 'Quality: Test & Coverage');
  const step = (job, name) => workflow.jobs[job].steps.find((entry) => entry.name === name);
  for (const job of ['test-app', 'test-ui']) {
    assert.equal(workflow.jobs[job].if, undefined, `${job} must not be conditional`);
  }
  assert.equal(step('test-app', 'Run app tests').run, 'npm test');
  assert.match(step('test-ui', 'Run ui tests').run, /npm run test:unit -- --maxWorkers=1/u);
});
