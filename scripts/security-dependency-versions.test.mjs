import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function readJson(path) {
  return JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
}

function compareSemver(a, b) {
  const aParts = a.split('.').map(Number);
  const bParts = b.split('.').map(Number);

  for (let index = 0; index < Math.max(aParts.length, bParts.length); index += 1) {
    const difference = (aParts[index] ?? 0) - (bParts[index] ?? 0);
    if (difference !== 0) return difference;
  }

  return 0;
}

function resolvedVersion(lockfile, packageName) {
  return lockfile.packages?.[`node_modules/${packageName}`]?.version;
}

test('every baseline-browser-mapping resolution includes the invalid-input fix', () => {
  let resolutions = 0;
  for (const workspace of ['.', 'app', 'ui', 'e2e', 'apps/demo', 'apps/web']) {
    const lockfile = readJson(`${workspace}/package-lock.json`);
    for (const [path, entry] of Object.entries(lockfile.packages)) {
      if (!path.endsWith('node_modules/baseline-browser-mapping')) continue;
      resolutions += 1;
      assert.ok(
        compareSemver(entry.version, '2.11.0') >= 0,
        `${workspace}/${path} ${entry.version} predates the GHSA-w5vr-8v7q-w6rv fix`,
      );
    }
  }
  assert.ok(resolutions > 0, 'expected baseline-browser-mapping resolutions in workspace locks');
});

test('Vitest and its mocker include the redirect path validation fix', () => {
  for (const workspace of ['.', 'app', 'ui', 'apps/demo']) {
    const manifest = readJson(`${workspace}/package.json`);
    assert.ok(compareSemver(manifest.devDependencies.vitest, '4.1.11') >= 0, workspace);
    const lockfile = readJson(`${workspace}/package-lock.json`);
    const found = new Set();
    for (const [path, entry] of Object.entries(lockfile.packages)) {
      if (!/node_modules\/(?:vitest|@vitest\/mocker)$/.test(path)) continue;
      found.add(path.endsWith('node_modules/vitest') ? 'vitest' : '@vitest/mocker');
      assert.ok(compareSemver(entry.version, '4.1.11') >= 0, `${workspace}/${path}`);
    }
    assert.deepEqual([...found].sort(), ['@vitest/mocker', 'vitest'], `${workspace} resolutions`);
  }
});

test('Joi includes the rename and custom-message prototype fixes in app and e2e', () => {
  for (const workspace of ['app', 'e2e']) {
    const manifest = readJson(`${workspace}/package.json`);
    assert.ok(
      compareSemver(manifest.dependencies?.joi ?? manifest.overrides?.joi, '18.2.5') >= 0,
      workspace,
    );
    const lockfile = readJson(`${workspace}/package-lock.json`);
    for (const [path, entry] of Object.entries(lockfile.packages)) {
      if (!path.endsWith('node_modules/joi')) continue;
      assert.ok(compareSemver(entry.version, '18.2.5') >= 0, `${workspace}/${path}`);
    }
  }
});

test('Nodemailer includes the address parser and legacy content-access fixes', () => {
  assert.ok(compareSemver(readJson('app/package.json').dependencies.nodemailer, '9.1.1') >= 0);
  let resolutions = 0;
  for (const workspace of ['.', 'app', 'ui', 'e2e', 'apps/demo', 'apps/web']) {
    for (const [path, entry] of Object.entries(
      readJson(`${workspace}/package-lock.json`).packages,
    )) {
      if (!path.endsWith('node_modules/nodemailer')) continue;
      resolutions += 1;
      assert.ok(compareSemver(entry.version, '9.1.1') >= 0, `${workspace}/${path}`);
    }
  }
  assert.ok(resolutions > 0, 'expected Nodemailer resolutions in workspace locks');
});

function isJsYamlPatched(version) {
  const major = Number(version.split('.')[0]);
  return (
    (major === 3 && compareSemver(version, '3.15.2') >= 0) ||
    (major === 4 && compareSemver(version, '4.3.2') >= 0)
  );
}

test('isJsYamlPatched accepts only patched releases on vetted major lines', () => {
  for (const [version, expected] of [
    ['3.15.1', false],
    ['3.15.2', true],
    ['3.16.0', true],
    ['4.0.0', false],
    ['4.3.1', false],
    ['4.3.2', true],
    ['4.4.0', true],
    ['5.0.0', false],
  ]) {
    assert.equal(isJsYamlPatched(version), expected, version);
  }
});

test('every js-yaml resolution counts empty merge sources against its budget', () => {
  assert.ok(isJsYamlPatched(readJson('e2e/package.json').overrides['js-yaml']));
  let resolutions = 0;
  for (const workspace of ['.', 'app', 'ui', 'e2e', 'apps/demo', 'apps/web']) {
    for (const [path, entry] of Object.entries(
      readJson(`${workspace}/package-lock.json`).packages,
    )) {
      if (!path.endsWith('node_modules/js-yaml')) continue;
      resolutions += 1;
      assert.ok(isJsYamlPatched(entry.version), `${workspace}/${path}`);
    }
  }
  assert.ok(resolutions > 0, 'expected js-yaml resolutions in workspace locks');
});

test('Artillery uses csv-parse with the duplicate-column prototype fix', () => {
  const manifest = readJson('e2e/package.json');
  const lockfile = readJson('e2e/package-lock.json');
  assert.equal(manifest.overrides?.['csv-parse'], '7.0.3');
  const artilleryCsv =
    resolvedVersion(lockfile, 'artillery/node_modules/csv-parse') ??
    resolvedVersion(lockfile, 'csv-parse');
  assert.equal(artilleryCsv, '7.0.3');
  assert.equal(
    manifest.scripts.postinstall,
    'node ../scripts/patch-artillery-csv.mjs && node ../scripts/patch-artillery-dom.mjs',
  );
});

// Only the 4.x line is vetted now: 4.1.3 carries the August 2026 host-confusion
// and SSRF fixes in addition to the earlier CVE-2026-16221 fix.
// The transitional 3.1.4 branch was dropped once the override moved to 4.x,
// and any other major (including a future 5.x) fails until explicitly vetted.
function isFastUriPatched(version) {
  const major = Number(version.split('.')[0]);
  return major === 4 && compareSemver(version, '4.1.3') >= 0;
}

test('isFastUriPatched only accepts vetted 4.x releases at or above 4.1.3', () => {
  assert.ok(!isFastUriPatched('3.1.4'), '3.x is no longer a supported line and should fail');
  assert.ok(
    !isFastUriPatched('4.1.1'),
    '4.1.1 predates the backslash-authority fix and should fail',
  );
  assert.ok(!isFastUriPatched('4.1.2'), '4.1.2 predates the August advisory fixes');
  assert.ok(isFastUriPatched('4.1.3'), '4.1.3 (current floor) should pass');
  assert.ok(!isFastUriPatched('5.0.0'), 'an unvetted future major should fail');
});

// fast-uri is pinned to 4.1.3 in app/ and ui/ for the August 2026 advisory batch.
test('fast-uri is pinned to a patched release in app and ui', () => {
  for (const workspace of ['app', 'ui']) {
    const manifest = readJson(`${workspace}/package.json`);
    const lockfile = readJson(`${workspace}/package-lock.json`);

    assert.ok(isFastUriPatched(manifest.overrides?.['fast-uri']), `${workspace} override`);
    assert.ok(isFastUriPatched(resolvedVersion(lockfile, 'fast-uri')), `${workspace} lockfile`);
  }
});

// brace-expansion 5.0.8 was vulnerable to CVE-2026-69152 (GHSA-rgw5-rvv9-x895),
// patched in 5.0.9.
test('brace-expansion is pinned to a patched release in app, ui, and e2e', () => {
  for (const workspace of ['app', 'ui', 'e2e']) {
    const manifest = readJson(`${workspace}/package.json`);
    const lockfile = readJson(`${workspace}/package-lock.json`);

    assert.ok(
      compareSemver(manifest.overrides?.['brace-expansion'], '5.0.9') >= 0,
      `${workspace} override`,
    );
    assert.ok(
      compareSemver(resolvedVersion(lockfile, 'brace-expansion'), '5.0.9') >= 0,
      `${workspace} lockfile`,
    );
  }
});

// ip-address 10.2.0 was vulnerable to CVE-2026-54272, CVE-2026-69192, and
// CVE-2026-69198 (pulled in via express-rate-limit and mqtt -> socks in
// app), patched in 10.3.1.
test('ip-address is pinned to a patched release in app', () => {
  const manifest = readJson('app/package.json');
  const lockfile = readJson('app/package-lock.json');

  assert.ok(compareSemver(manifest.overrides?.['ip-address'], '10.3.1') >= 0, 'app override');
  assert.ok(compareSemver(resolvedVersion(lockfile, 'ip-address'), '10.3.1') >= 0, 'app lockfile');
});

test('fast-xml-parser is pinned to the patched release in app', () => {
  const manifest = readJson('app/package.json');
  const lockfile = readJson('app/package-lock.json');

  assert.ok(compareSemver(manifest.dependencies?.['fast-xml-parser'], '5.12.0') >= 0);
  assert.ok(compareSemver(manifest.overrides?.['fast-xml-parser'], '5.12.0') >= 0);
  assert.ok(compareSemver(resolvedVersion(lockfile, 'fast-xml-parser'), '5.12.0') >= 0);
});

test('sharp is pinned to a patched release in the website', () => {
  const manifest = readJson('apps/web/package.json');
  const lockfile = readJson('apps/web/package-lock.json');

  assert.ok(compareSemver(manifest.overrides?.sharp, '0.35.5') >= 0);
  assert.ok(compareSemver(resolvedVersion(lockfile, 'sharp'), '0.35.5') >= 0);
});

test('Next.js is pinned past the Windows server execution advisory', () => {
  const manifest = readJson('apps/web/package.json');
  const lockfile = readJson('apps/web/package-lock.json');

  // Floor, not an exact pin: 16.3.3 closed the advisory, and routine
  // Renovate bumps past it must not fail the guard (16.x only — a new major
  // is a deliberate migration, not a routine bump).
  const manifestNext = manifest.dependencies?.next;
  assert.ok(manifestNext?.startsWith('16.'), 'apps/web next must stay on the vetted 16.x line');
  assert.ok(compareSemver(manifestNext, '16.3.3') >= 0);
  const resolvedNext = resolvedVersion(lockfile, 'next');
  assert.match(resolvedNext, /^16\./, 'apps/web lockfile next must stay on the vetted 16.x line');
  assert.ok(compareSemver(resolvedNext, '16.3.3') >= 0);
});

test('the rc.5 changelog records the Next.js security refresh', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const rc5Header = '## [1.6.0-rc.5]';
  const rc4Header = '## [1.6.0-rc.4]';
  const rc5Start = changelog.indexOf(rc5Header);
  const rc4Start = changelog.indexOf(rc4Header, rc5Start + rc5Header.length);

  assert.notEqual(rc5Start, -1, 'missing rc.5 changelog header');
  assert.notEqual(rc4Start, -1, 'missing rc.4 changelog boundary');

  const rc5 = changelog.slice(rc5Start, rc4Start);

  assert.match(rc5, /Next\.js 16\.2\.11/);
  assert.match(rc5, /GHSA-6gpp-xcg3-4w24/);
  assert.match(rc5, /GHSA-m99w-x7hq-7vfj/);
  assert.match(rc5, /GHSA-89xv-2m56-2m9x/);
});

test('the rc.3 changelog records the security dependency refresh', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const rc3Header = '## [1.6.0-rc.3]';
  const rc2Header = '## [1.6.0-rc.2]';
  const rc3Start = changelog.indexOf(rc3Header);
  const rc2Start = changelog.indexOf(rc2Header, rc3Start + rc3Header.length);

  assert.notEqual(rc3Start, -1, 'missing rc.3 changelog header');
  assert.notEqual(rc2Start, -1, 'missing rc.2 changelog boundary');

  const rc3 = changelog.slice(rc3Start, rc2Start);

  assert.match(rc3, /CVE-2026-16221/);
  assert.match(rc3, /GHSA-8r6m-32jq-jx6q/);
  assert.match(rc3, /GHSA-f88m-g3jw-g9cj/);
  assert.match(rc3, /`fast-uri` to 3\.1\.4/);
  assert.match(rc3, /`fast-xml-parser` to 5\.10\.1/);
  assert.match(rc3, /`sharp` dependency to 0\.35\.3/);
});

const septemberSecurityFloors = {
  dompurify: { 3: '3.4.16' },
  axios: { 1: '1.21.0' },
  domutils: { 4: '4.1.0' },
  // 2.x is the root lockfile's openapi-typescript -> @redocly/openapi-core ->
  // minimatch 5.1.9 chain (dev tooling for api:client:check). minimatch 5
  // calls brace-expansion as a function, which 5.x no longer exports.
  'brace-expansion': { 2: '2.1.8', 5: '5.0.12' },
  next: { 16: '16.3.8' },
  nodemailer: { 10: '10.1.4' },
  undici: { 7: '7.30.1', 8: '8.12.2' },
  '@grpc/grpc-js': { 1: '1.14.5' },
  moment: { 2: '2.31.0' },
  'fast-uri': { 4: '4.2.3' },
  'body-parser': { 2: '2.4.0' },
  zod: { 4: '4.6.6' },
  'serialize-javascript': { 7: '7.1.3' },
  '@azure/msal-node': { 7: '7.1.0' },
  'ip-address': { 10: '10.7.1' },
};

function assertSeptemberSecurityFloors(workspace, lockfile, found) {
  for (const [path, entry] of Object.entries(lockfile.packages)) {
    // A link entry (`link: true`) points at a local package rather than a registry
    // resolution and carries no version of its own, so there is no floor to check.
    if (typeof entry.version !== 'string') continue;
    for (const [name, floors] of Object.entries(septemberSecurityFloors)) {
      if (!path.endsWith(`node_modules/${name}`)) continue;
      found.add(name);
      const floor = floors[Number(entry.version.split('.')[0])];
      assert.ok(floor, `${workspace}/${path} uses an unvetted major: ${entry.version}`);
      assert.ok(
        compareSemver(entry.version, floor) >= 0,
        `${workspace}/${path}: ${entry.version} < ${floor}`,
      );
    }
  }
}

test('workspace resolutions include the September runtime security fixes', () => {
  const found = new Set();
  for (const workspace of ['.', 'app', 'ui', 'e2e', 'apps/demo', 'apps/web']) {
    assertSeptemberSecurityFloors(workspace, readJson(`${workspace}/package-lock.json`), found);
  }
  assert.deepEqual([...found].sort(), Object.keys(septemberSecurityFloors).sort());
});

test('September floor check skips lockfile entries without a version', () => {
  const found = new Set();
  assert.doesNotThrow(() =>
    assertSeptemberSecurityFloors(
      'fixture',
      {
        packages: {
          'node_modules/axios': { resolved: 'packages/axios', link: true },
          'node_modules/next': { version: '16.3.8' },
        },
      },
      found,
    ),
  );
  assert.deepEqual([...found], ['next']);
  assert.throws(
    () =>
      assertSeptemberSecurityFloors(
        'fixture',
        { packages: { 'node_modules/next': { version: '17.0.0' } } },
        new Set(),
      ),
    /fixture\/node_modules\/next uses an unvetted major: 17\.0\.0/,
  );
});

test('minimatch tooling resolutions include the wildcard and cache fixes', () => {
  for (const workspace of ['app', 'ui', 'e2e']) {
    const manifest = readJson(`${workspace}/package.json`);
    const minimum = manifest.overrides.minimatch.replace(/^\^/u, '');
    assert.ok(compareSemver(minimum, '11.0.10') >= 0, `${workspace} override floor`);
    let resolutions = 0;
    for (const [path, entry] of Object.entries(
      readJson(`${workspace}/package-lock.json`).packages,
    )) {
      if (!path.endsWith('node_modules/minimatch')) continue;
      resolutions += 1;
      assert.ok(
        compareSemver(entry.version, '11.0.10') >= 0,
        `${workspace}/${path} ${entry.version} predates GHSA-3924-r96c-gp9w fix`,
      );
    }
    assert.ok(resolutions > 0, `${workspace} expected minimatch tooling resolution`);
  }
});

test('Vue I18n and its Intlify runtime packages resolve to patched 11.x releases', () => {
  const packages = readJson('ui/package-lock.json').packages;
  const found = new Set();
  for (const [path, entry] of Object.entries(packages)) {
    const match = path.match(/(?:^|\/)node_modules\/(vue-i18n|@intlify\/(?:core-base|shared))$/u);
    if (!match) continue;
    found.add(match[1]);
    assert.match(entry.version, /^11\.\d+\.\d+$/u, path);
    assert.ok(compareSemver(entry.version, '11.4.22') >= 0, `${path} ${entry.version}`);
  }
  assert.deepEqual([...found].sort(), ['@intlify/core-base', '@intlify/shared', 'vue-i18n']);
});
