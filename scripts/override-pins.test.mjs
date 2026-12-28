import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

// Renovate updates a range override's lockfile with `npm install <name>@<version>`, which npm
// rejects with EOVERRIDE, so the PR arrives with a stale lockfile and `npm ci` fails. With an
// exact pin Renovate edits the override itself and a plain install works.
const ALLOWED = /^(?:\d+\.\d+\.\d+|\$.+)$/;

function rangeOverrides(overrides, path) {
  return Object.entries(overrides).flatMap(([name, value]) => {
    const keys = [...path, name];
    if (typeof value === 'object') return rangeOverrides(value, keys);
    return ALLOWED.test(value) ? [] : [`${keys.join(' > ')}: ${value}`];
  });
}

test('every npm override is an exact version or a $name reference', () => {
  const manifests = execFileSync('git', ['ls-files', '--', '*package-lock.json'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean)
    .map((lockPath) => join(dirname(lockPath), 'package.json'));
  assert.ok(manifests.length > 0, 'found no committed package-lock.json to check');

  const violations = manifests.flatMap((manifest) => {
    const { overrides = {} } = JSON.parse(readFileSync(join(repositoryRoot, manifest), 'utf8'));
    return rangeOverrides(overrides, [manifest]);
  });
  assert.deepEqual(violations, []);
});
