import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { extractChangelogEntry } from './extract-changelog-entry.mjs';

const changelog = readFileSync('CHANGELOG.md', 'utf8');
const repositoryUrl = 'https://github.com/CodesWhat/drydock';

function getLinkDefinitions(markdown) {
  return [...markdown.matchAll(/^\[([^\]]+)\]:\s+(\S+)\s*$/gmu)].map((match) => ({
    label: match[1],
    url: match[2],
  }));
}

function getBulletIdentities(entry) {
  return entry
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.match(/^- \*\*([^*]+)\*\*/u)?.[1] ?? line)
    .sort();
}

test('every linked changelog heading has exactly one link definition', () => {
  const headings = [...changelog.matchAll(/^## \[([^\]]+)\]/gmu)].map((match) => match[1]);
  const definitions = getLinkDefinitions(changelog);
  const counts = new Map();

  assert.equal(
    new Set(headings).size,
    headings.length,
    'every bracketed changelog heading must be unique',
  );
  assert.equal(
    new Set(definitions.map(({ label }) => label)).size,
    definitions.length,
    'every changelog link definition must be unique',
  );
  assert.deepEqual(
    definitions.map(({ label }) => label).filter((label) => !new Set(headings).has(label)),
    [],
    'remove link definitions that do not have a matching changelog heading',
  );

  for (const definition of definitions) {
    counts.set(definition.label, (counts.get(definition.label) ?? 0) + 1);
  }

  assert.deepEqual(
    headings.filter((heading) => counts.get(heading) !== 1),
    [],
    'add one and only one bottom-of-file link definition for every bracketed heading',
  );
});

test('v1.7 RC and prior releases have a complete chronological comparison-link chain', () => {
  const definitions = new Map(getLinkDefinitions(changelog).map(({ label, url }) => [label, url]));
  const expected = new Map([
    ['Unreleased', `${repositoryUrl}/compare/v1.8.2...HEAD`],
    ['1.8.2', `${repositoryUrl}/compare/v1.8.1...v1.8.2`],
    ['1.8.2-rc.2', `${repositoryUrl}/compare/v1.8.2-rc.1...v1.8.2-rc.2`],
    ['1.8.2-rc.1', `${repositoryUrl}/compare/v1.8.1...v1.8.2-rc.1`],
    ['1.8.1', `${repositoryUrl}/compare/v1.8.0...v1.8.1`],
    ['1.8.1-rc.1', `${repositoryUrl}/compare/v1.8.0-rc.18...v1.8.1-rc.1`],
    ['1.8.0', `${repositoryUrl}/compare/v1.7.0...v1.8.0`],
    ['1.8.0-rc.17', `${repositoryUrl}/compare/v1.8.0-rc.16...v1.8.0-rc.17`],
    ['1.8.0-rc.16', `${repositoryUrl}/compare/v1.8.0-rc.15...v1.8.0-rc.16`],
    ['1.8.0-rc.15', `${repositoryUrl}/compare/v1.8.0-rc.14...v1.8.0-rc.15`],
    ['1.8.0-rc.14', `${repositoryUrl}/compare/v1.8.0-rc.13...v1.8.0-rc.14`],
    ['1.8.0-rc.13', `${repositoryUrl}/compare/v1.8.0-rc.12...v1.8.0-rc.13`],
    ['1.8.0-rc.12', `${repositoryUrl}/compare/v1.8.0-rc.11...v1.8.0-rc.12`],
    ['1.8.0-rc.11', `${repositoryUrl}/compare/v1.8.0-rc.10...v1.8.0-rc.11`],
    ['1.8.0-rc.10', `${repositoryUrl}/compare/v1.8.0-rc.9...v1.8.0-rc.10`],
    ['1.8.0-rc.9', `${repositoryUrl}/compare/v1.8.0-rc.8...v1.8.0-rc.9`],
    ['1.8.0-rc.8', `${repositoryUrl}/compare/v1.8.0-rc.7...v1.8.0-rc.8`],
    ['1.8.0-rc.7', `${repositoryUrl}/compare/v1.8.0-rc.6...v1.8.0-rc.7`],
    ['1.8.0-rc.6', `${repositoryUrl}/compare/v1.8.0-rc.5...v1.8.0-rc.6`],
    ['1.8.0-rc.5', `${repositoryUrl}/compare/v1.8.0-rc.4...v1.8.0-rc.5`],
    ['1.8.0-rc.4', `${repositoryUrl}/compare/v1.8.0-rc.3...v1.8.0-rc.4`],
    ['1.8.0-rc.3', `${repositoryUrl}/compare/v1.8.0-rc.2...v1.8.0-rc.3`],
    ['1.8.0-rc.2', `${repositoryUrl}/compare/v1.8.0-rc.1...v1.8.0-rc.2`],
    ['1.8.0-rc.1', `${repositoryUrl}/compare/v1.7.0-rc.24...v1.8.0-rc.1`],
    ['1.7.0-rc.10', `${repositoryUrl}/compare/v1.7.0-rc.9...v1.7.0-rc.10`],
    ['1.7.0-rc.9', `${repositoryUrl}/compare/v1.7.0-rc.8...v1.7.0-rc.9`],
    ['1.7.0-rc.8', `${repositoryUrl}/compare/v1.7.0-rc.7...v1.7.0-rc.8`],
    ['1.7.0-rc.7', `${repositoryUrl}/compare/v1.7.0-rc.6...v1.7.0-rc.7`],
    ['1.7.0-rc.6', `${repositoryUrl}/compare/v1.7.0-rc.5...v1.7.0-rc.6`],
    ['1.7.0-rc.5', `${repositoryUrl}/compare/v1.7.0-rc.4...v1.7.0-rc.5`],
    ['1.7.0-rc.4', `${repositoryUrl}/compare/v1.7.0-rc.3...v1.7.0-rc.4`],
    ['1.7.0-rc.3', `${repositoryUrl}/compare/v1.7.0-rc.2...v1.7.0-rc.3`],
    ['1.7.0-rc.2', `${repositoryUrl}/compare/v1.7.0-rc.1...v1.7.0-rc.2`],
    ['1.7.0-rc.1', `${repositoryUrl}/compare/v1.6.0...v1.7.0-rc.1`],
    ['1.6.0', `${repositoryUrl}/compare/v1.6.0-rc.13...v1.6.0`],
    ['1.6.0-rc.13', `${repositoryUrl}/compare/v1.6.0-rc.12...v1.6.0-rc.13`],
    ['1.6.0-rc.12', `${repositoryUrl}/compare/v1.6.0-rc.11...v1.6.0-rc.12`],
    ['1.6.0-rc.11', `${repositoryUrl}/compare/v1.6.0-rc.10...v1.6.0-rc.11`],
    ['1.6.0-rc.10', `${repositoryUrl}/compare/v1.6.0-rc.9...v1.6.0-rc.10`],
    ['1.6.0-rc.9', `${repositoryUrl}/compare/v1.6.0-rc.8...v1.6.0-rc.9`],
    ['1.6.0-rc.8', `${repositoryUrl}/compare/v1.6.0-rc.7...v1.6.0-rc.8`],
    ['1.6.0-rc.7', `${repositoryUrl}/compare/v1.6.0-rc.6...v1.6.0-rc.7`],
    ['1.6.0-rc.6', `${repositoryUrl}/compare/v1.6.0-rc.5...v1.6.0-rc.6`],
    ['1.6.0-rc.5', `${repositoryUrl}/compare/v1.6.0-rc.4...v1.6.0-rc.5`],
    ['1.6.0-rc.4', `${repositoryUrl}/compare/v1.6.0-rc.3...v1.6.0-rc.4`],
    ['1.6.0-rc.3', `${repositoryUrl}/compare/v1.6.0-rc.2...v1.6.0-rc.3`],
    ['1.6.0-rc.2', `${repositoryUrl}/compare/v1.6.0-rc.1...v1.6.0-rc.2`],
    ['1.6.0-rc.1', `${repositoryUrl}/compare/v1.5.2...v1.6.0-rc.1`],
    ['1.5.2', `${repositoryUrl}/compare/v1.5.2-rc.5...v1.5.2`],
    ['1.5.2-rc.5', `${repositoryUrl}/compare/v1.5.2-rc.4...v1.5.2-rc.5`],
    ['1.5.2-rc.4', `${repositoryUrl}/compare/v1.5.2-rc.3...v1.5.2-rc.4`],
    ['1.5.2-rc.3', `${repositoryUrl}/compare/v1.5.2-rc.2...v1.5.2-rc.3`],
    ['1.5.2-rc.2', `${repositoryUrl}/compare/v1.5.2-rc.1...v1.5.2-rc.2`],
    ['1.5.2-rc.1', `${repositoryUrl}/compare/v1.5.1...v1.5.2-rc.1`],
    ['1.5.1', `${repositoryUrl}/compare/v1.5.1-rc.6...v1.5.1`],
    ['1.5.1-rc.6', `${repositoryUrl}/compare/v1.5.1-rc.5...v1.5.1-rc.6`],
    ['1.5.1-rc.5', `${repositoryUrl}/compare/v1.5.1-rc.4...v1.5.1-rc.5`],
    ['1.5.1-rc.4', `${repositoryUrl}/compare/v1.5.1-rc.3...v1.5.1-rc.4`],
    ['1.5.1-rc.3', `${repositoryUrl}/compare/v1.5.1-rc.2...v1.5.1-rc.3`],
    ['1.5.1-rc.2', `${repositoryUrl}/compare/v1.5.1-rc.1...v1.5.1-rc.2`],
    ['1.5.1-rc.1', `${repositoryUrl}/compare/v1.5.0...v1.5.1-rc.1`],
  ]);

  for (let candidate = 11; candidate <= 24; candidate += 1) {
    expected.set(
      `1.7.0-rc.${candidate}`,
      `${repositoryUrl}/compare/v1.7.0-rc.${candidate - 1}...v1.7.0-rc.${candidate}`,
    );
  }
  expected.set('1.6.1', `${repositoryUrl}/compare/v1.6.0...v1.6.1`);
  for (let candidate = 1; candidate <= 15; candidate += 1) {
    const previous = candidate === 1 ? 'v1.6.0' : `v1.6.1-rc.${candidate - 1}`;
    expected.set(
      `1.6.1-rc.${candidate}`,
      `${repositoryUrl}/compare/${previous}...v1.6.1-rc.${candidate}`,
    );
  }

  for (const [label, expectedUrl] of expected) {
    assert.equal(definitions.get(label), expectedUrl, `incorrect or missing [${label}] link`);
  }
});

test('v1.8.2 RC2 describes the rebuilt runtime and retains the registry fix', () => {
  const entry = extractChangelogEntry(changelog, 'v1.8.2-rc.2');

  assert.ok(entry.includes('Node.js 24.24.0'));
  assert.ok(entry.includes('BusyBox 1.37.0-r35'));
  assert.ok(entry.includes('dd.registry.lookup.image'));
  assert.ok(!entry.includes('to GA unchanged'));
});

test('real changelog exposes nonempty v1.8.1 GA release notes', () => {
  const entry = extractChangelogEntry(changelog, 'v1.8.1');

  assert.match(entry, /^## \[1\.8\.1\] - \d{4}-\d{2}-\d{2}$/mu);
  assert.match(entry, /Promotes `1\.8\.1-rc\.1` to GA unchanged/u);
  for (const heading of ['Security', 'Fixed']) {
    assert.match(entry, new RegExp(`^### ${heading}$`, 'mu'));
  }
  // The rc.1 section stays below the GA entry as history; the entry must stop before it.
  assert.doesNotMatch(entry, /^## \[1\.8\.1-rc\.1\]/mu);
  assert.match(changelog, /^## \[1\.8\.1-rc\.1\]/mu);

  for (const marker of ['SQLite changes the on-disk store', 'GHSA-37g9-w4hg-h9qr', '`ws`']) {
    assert.ok(entry.includes(marker), `v1.8.1 GA notes must include: ${marker}`);
  }
});

test('real changelog exposes nonempty v1.8.0 GA release notes', () => {
  const entry = extractChangelogEntry(changelog, 'v1.8.0');

  assert.match(entry, /^## \[1\.8\.0\] - \d{4}-\d{2}-\d{2}$/mu);
  assert.match(entry, /Consolidates the `1\.8\.0-rc\.1` … `1\.8\.0-rc\.18` prereleases\./u);
  for (const heading of ['Added', 'Changed', 'Fixed', 'Removed', 'Security']) {
    assert.match(entry, new RegExp(`^### ${heading}$`, 'mu'));
  }
  // The rc sections stay below the GA entry as history; the entry must stop before them.
  assert.doesNotMatch(entry, /^## \[1\.8\.0-rc\.18\]/mu);
  assert.match(changelog, /^## \[1\.8\.0-rc\.18\]/mu);

  for (const marker of [
    'SQLite changes the on-disk store',
    'GHSA-37g9-w4hg-h9qr',
    '`DD_EXPERIMENTAL_PORTWING=false`',
    '**SQLite store.**',
    '**Approval queue.**',
    '**BREAKING: MQTT state topics',
    'Credentials stay with their registry',
  ]) {
    assert.ok(entry.includes(marker), `v1.8.0 GA notes must include: ${marker}`);
  }
});

test('real changelog exposes nonempty v1.5.2 GA release notes', () => {
  const entry = extractChangelogEntry(changelog, 'v1.5.2');

  assert.match(entry, /^## \[1\.5\.2\] [–—-] \d{4}-\d{2}-\d{2}$/mu);
  assert.match(entry, /Consolidates the `1\.5\.2-rc\.1` … `1\.5\.2-rc\.5` prereleases\./u);
  assert.match(entry, /^### Fixed$/mu);
  assert.match(entry, /^### Changed$/mu);
  assert.doesNotMatch(entry, /^## \[1\.5\.2-rc\.5\]/mu);

  for (const marker of [
    'Container update policy is no longer lost',
    'Pinned semver tags',
    'Informational version visibility',
    'Tooltip text now wraps',
    'Orphaned replacement container',
  ]) {
    assert.ok(entry.includes(marker), `v1.5.2 GA notes must include: ${marker}`);
  }

  const prereleaseBullets = [1, 2, 3, 4, 5]
    .flatMap((releaseCandidate) =>
      getBulletIdentities(extractChangelogEntry(changelog, `v1.5.2-rc.${releaseCandidate}`)),
    )
    .sort();
  assert.deepEqual(
    getBulletIdentities(entry),
    prereleaseBullets,
    'GA notes must contain every rc.1–rc.5 bullet exactly once',
  );
});

test('real changelog exposes nonempty v1.6.0 GA release notes', () => {
  const entry = extractChangelogEntry(changelog, 'v1.6.0');

  assert.match(entry, /^## \[1\.6\.0\] [–—-] \d{4}-\d{2}-\d{2}$/mu);
  assert.match(entry, /Consolidates the `1\.6\.0-rc\.1` … `1\.6\.0-rc\.13` prereleases\./u);
  assert.match(entry, /^### Added$/mu);
  assert.match(entry, /^### Changed$/mu);
  assert.match(entry, /^### Fixed$/mu);
  assert.match(entry, /^### Security$/mu);
  // Two halves, and the first is nearly free: extractChangelogEntry stops at
  // the next top-level heading, so on its own it proves almost nothing. The
  // one that carries weight is the second, because the rc sections are kept
  // below the GA entry on purpose and a rollup that deleted them would still
  // satisfy every other assertion here.
  assert.doesNotMatch(entry, /^## \[1\.6\.0-rc\.13\]/mu);
  assert.match(changelog, /^## \[1\.6\.0-rc\.13\]/mu);

  // v1.6.0 rolls up thirteen release candidates by theme rather than
  // concatenating every rc bullet verbatim (unlike the v1.5.2 GA entry
  // above, which consolidated a five-candidate series bullet-for-bullet).
  // These markers pin the major themes the GA notes must still cover.
  for (const marker of [
    'Portwing edge and agent integration',
    'maturity stabilization gate',
    'Per-rule notification templates',
    'Every major list view is responsive',
    'Unversioned `/api/*` and `WS /api/log/stream` aliases are gone',
    'Anonymous access fails closed',
  ]) {
    assert.ok(entry.includes(marker), `v1.6.0 GA notes must include: ${marker}`);
  }
});

test('v1.8.2 promotes RC2 with the registry fix and runtime updates', () => {
  const entry = extractChangelogEntry(changelog, 'v1.8.2');
  assert.ok(entry.includes('Promotes `1.8.2-rc.2` to GA unchanged.'));
  assert.ok(entry.includes('dd.registry.lookup.image'));
  assert.ok(entry.includes('BusyBox 1.37.0-r35'));
  assert.ok(entry.includes('Node.js 24.24.0'));
});
