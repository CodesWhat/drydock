import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const scriptPath = path.join(process.cwd(), 'scripts', 'prune-stryker-incremental.mjs');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runScript(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });
}

function writeIncremental(filePath, report) {
  fs.writeFileSync(filePath, JSON.stringify(report));
}

test('drops files outside the mutate globs and keeps everything else', () => {
  const tmpDir = makeTempDir('prune-stryker-');
  const incrementalPath = path.join(tmpDir, 'incremental.json');
  const testFiles = { 'Docker.test.ts': { tests: [{ id: '0', name: 'works' }] } };
  writeIncremental(incrementalPath, {
    schemaVersion: '2',
    thresholds: { high: 80, low: 60 },
    files: {
      'triggers/providers/docker/Docker.ts': { language: 'typescript', mutants: [{ id: '1' }] },
      'triggers/providers/docker/Docker.test.helpers.ts': { mutants: [{ id: '2' }, { id: '3' }] },
      'triggers/providers/docker/Docker.test.ts': { mutants: [{ id: '4' }] },
      'triggers/providers/docker/Docker.fuzz.test.ts': { mutants: [{ id: '5' }] },
      'triggers/types.d.ts': { mutants: [{ id: '6' }] },
      'triggers/Docker.typecheck.ts': { mutants: [{ id: '7' }] },
      'test/helpers.ts': { mutants: [{ id: '8' }] },
    },
    testFiles,
  });

  const result = runScript([incrementalPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Pruned 6 file\(s\) \(7 mutant\(s\)\)/);

  const pruned = JSON.parse(fs.readFileSync(incrementalPath, 'utf8'));
  assert.deepEqual(Object.keys(pruned.files), ['triggers/providers/docker/Docker.ts']);
  assert.deepEqual(pruned.testFiles, testFiles);
  assert.equal(pruned.schemaVersion, '2');
  assert.deepEqual(pruned.thresholds, { high: 80, low: 60 });
});

test('leaves a clean baseline byte-for-byte untouched', () => {
  const tmpDir = makeTempDir('prune-stryker-clean-');
  const incrementalPath = path.join(tmpDir, 'incremental.json');
  const original = '{"files":{"src/a.ts":{"mutants":[]}}}';
  fs.writeFileSync(incrementalPath, original);

  const result = runScript([incrementalPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Pruned 0 file\(s\)/);
  assert.equal(fs.readFileSync(incrementalPath, 'utf8'), original);
});

test('a missing incremental file is a cold start, not an error', () => {
  const tmpDir = makeTempDir('prune-stryker-missing-');
  const result = runScript([path.join(tmpDir, 'absent.json')]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No incremental file/);
});

test('an unreadable incremental file fails loudly', () => {
  const tmpDir = makeTempDir('prune-stryker-bad-');
  const incrementalPath = path.join(tmpDir, 'incremental.json');
  fs.writeFileSync(incrementalPath, '{not json');
  const result = runScript([incrementalPath]);
  assert.notEqual(result.status, 0);
});

test('requires a path argument', () => {
  const result = runScript([]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Usage/);
});
