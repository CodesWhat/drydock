import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const wrapper = fileURLToPath(new URL('./qlty-trufflehog.mjs', import.meta.url));
const listName = 'qlty-trufflehog-reviewed.json';

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const value = 'made-up-value-one';
const hash = (raw, rawV2 = '') =>
  createHash('sha256')
    .update(rawV2 ? `${raw}\0${rawV2}` : raw)
    .digest('hex');
const entry = { detector: 'Fake', path: 'docs/a.md', sha256: hash(value), reason: 'placeholder' };

const finding = (overrides = {}) =>
  JSON.stringify({
    SourceMetadata: { Data: { Filesystem: { file: overrides.file ?? 'docs/a.md' } } },
    DetectorName: overrides.detector ?? 'Fake',
    Raw: overrides.raw ?? value,
    RawV2: overrides.rawV2 ?? '',
  });

// Runs a copy of the wrapper in a throwaway repo with a stub trufflehog on PATH.
function run({ list = [entry], lines = [], status, stub, targets = ['docs/a.md'] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qlty-trufflehog-')));
  roots.push(root);
  for (const dir of ['scripts', 'bin', 'docs']) mkdirSync(join(root, dir));
  copyFileSync(wrapper, join(root, 'scripts', 'qlty-trufflehog.mjs'));
  writeFileSync(
    join(root, 'scripts', listName),
    typeof list === 'string' ? list : JSON.stringify(list),
  );
  writeFileSync(join(root, 'docs', 'a.md'), 'x\n');
  writeFileSync(join(root, 'docs', 'b.md'), 'x\n');
  writeFileSync(join(root, 'out'), lines.map((line) => `${line}\n`).join(''));
  if (stub !== null) {
    const body = stub ?? `/bin/cat out\nexit ${status ?? (lines.length > 0 ? 183 : 0)}`;
    writeFileSync(join(root, 'bin', 'trufflehog'), `#!/bin/sh\n${body}\n`);
    chmodSync(join(root, 'bin', 'trufflehog'), 0o755);
  }
  return spawnSync(
    process.execPath,
    ['scripts/qlty-trufflehog.mjs', 'filesystem', '--json', '--fail', ...targets],
    { cwd: root, env: { PATH: join(root, 'bin') }, encoding: 'utf8' },
  );
}

function assertReported(result, line) {
  assert.equal(result.status, 183, result.stderr);
  assert.equal(result.stdout, `${line}\n`);
}

function assertFailsClosed(options) {
  const result = run(options);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /qlty-trufflehog:/u);
  assert.ok(!result.stderr.includes(value));
}

test('a listed value is dropped', () => {
  const result = run({ lines: [finding()] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('an absolute finding path matches its repo-relative entry', () => {
  const result = run({
    stub: `printf '{"SourceMetadata":{"Data":{"Filesystem":{"file":"%s/docs/a.md"}}},"DetectorName":"Fake","Raw":"${value}"}\\n' "$PWD"\nexit 183`,
  });
  assert.equal(result.status, 0, result.stderr);
});

test('a clean scan passes', () => {
  assert.equal(run({ list: [] }).status, 0);
});

for (const [name, overrides] of [
  ['in another path', { file: 'docs/b.md' }],
  ['from another detector', { detector: 'Other' }],
  ['changed in the same file', { raw: 'made-up-value-two' }],
  ['with a changed second part', { rawV2: 'made-up-second-part' }],
]) {
  test(`a value ${name} is reported`, () => {
    const line = finding(overrides);
    assertReported(run({ lines: [finding(), line] }), line);
  });
}

test('only the listed findings are removed', () => {
  const line = finding({ raw: 'made-up-value-two' });
  assertReported(run({ lines: [finding(), line, finding()] }), line);
});

test('an entry whose value left a scanned file fails', () => {
  assertFailsClosed({ lines: [] });
});

test('an entry whose path is gone fails, even when not scanned', () => {
  assertFailsClosed({ list: [{ ...entry, path: 'docs/gone.md' }], targets: ['docs/b.md'] });
});

test('an entry for a file outside this batch is left alone', () => {
  assert.equal(run({ targets: ['docs/b.md'] }).status, 0);
});

for (const [name, options] of [
  ['a missing trufflehog binary', { stub: null }],
  ['a trufflehog crash', { stub: 'exit 2' }],
  ['a crash after partial output', { lines: [finding()], status: 1 }],
  ['a killed trufflehog', { stub: 'kill -9 $$' }],
  ['unparseable output', { lines: [`not json ${value}`], status: 183 }],
  ['a finding without a detector', { lines: ['{"Raw":"x"}'], status: 183 }],
  ['exit 183 with no finding', { status: 183 }],
  ['exit 0 with a finding', { lines: [finding()], status: 0 }],
  ['a list that is not JSON', { list: `[${value}` }],
  ['a list that is not an array', { list: '{}' }],
  ['an entry without a reason', { list: [{ ...entry, reason: '' }] }],
  ['an entry with an extra key', { list: [{ ...entry, extra: 'x' }] }],
  ['an entry with a bad hash', { list: [{ ...entry, sha256: 'abc' }] }],
  ['a wildcard path', { list: [{ ...entry, path: 'docs/*.md' }] }],
  ['a wildcard detector', { list: [{ ...entry, detector: '*' }] }],
  ['a duplicate entry', { list: [entry, entry], lines: [finding()] }],
]) {
  test(`${name} fails the lint`, () => assertFailsClosed(options));
}

test('every reviewed entry names a tracked file that still exists', () => {
  const root = dirname(dirname(wrapper));
  const list = JSON.parse(readFileSync(join(root, 'scripts', listName), 'utf8'));
  assert.ok(list.length > 0);
  for (const { path } of list) assert.ok(existsSync(join(root, path)), path);
});
