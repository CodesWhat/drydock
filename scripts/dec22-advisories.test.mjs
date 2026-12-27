import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

// Exceptions taken while v1.9.0-rc.15 soaks. An upgrade on any of these lockfiles fails this
// file on purpose: delete the matching triage entry, VEX document and row together.
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const exceptions = [
  {
    name: 'axios',
    lockfiles: { 'app/package-lock.json': '1.20.0' },
    cves: ['CVE-2026-139876', 'CVE-2026-144616'],
    dev: false,
  },
  {
    name: 'cron-parser',
    lockfiles: { 'app/package-lock.json': '5.10.0' },
    cves: ['CVE-2026-137058'],
    dev: false,
  },
  {
    name: 'parse5',
    lockfiles: { 'ui/package-lock.json': '8.0.1', 'e2e/package-lock.json': '7.3.0' },
    cves: ['CVE-2026-133245'],
    dev: true,
  },
  {
    name: 'domutils',
    lockfiles: { 'e2e/package-lock.json': '3.2.2' },
    cves: [
      'CVE-2026-145158',
      'CVE-2026-145164',
      'CVE-2026-145165',
      'CVE-2026-145166',
      'CVE-2026-145167',
      'CVE-2026-145168',
    ],
    dev: true,
  },
];

for (const { name, lockfiles, dev } of exceptions) {
  test(`the ${name} exceptions still match what the lockfiles resolve`, () => {
    for (const [lockfile, version] of Object.entries(lockfiles)) {
      const resolved = Object.entries(JSON.parse(read(lockfile)).packages).filter(([path]) =>
        path.endsWith(`node_modules/${name}`),
      );
      assert.ok(resolved.length > 0, `${name} left ${lockfile}, remove its exception`);
      for (const [path, entry] of resolved) {
        assert.equal(entry.version, version, `${lockfile}:${path} moved, remove its exception`);
        assert.equal(entry.dev === true, dev, `${lockfile}:${path} changed dependency scope`);
      }
    }
  });

  test(`the ${name} qlty triage is limited to its rules and lockfiles`, () => {
    const { cves } = exceptions.find((exception) => exception.name === name);
    const rules = cves.map((cve) => `osv-scanner:${cve}`);
    const stanzas = read('.qlty/qlty.toml')
      .split(/\n{2,}/u)
      .filter((stanza) => rules.some((rule) => stanza.includes(`"${rule}"`)));
    assert.equal(stanzas.length, 1);
    const [stanza] = stanzas;
    const list = (key) => {
      const source = stanza.match(new RegExp(`^${key} = (\\[[^\\]]*\\])$`, 'mu'))?.[1];
      assert.ok(source, `missing ${key}`);
      return JSON.parse(source.replace(/,\s*\]$/u, ']'));
    };
    assert.deepEqual(list('match\\.rules'), rules);
    assert.deepEqual(list('match\\.file_patterns'), Object.keys(lockfiles));
    assert.match(stanza, /^set\.ignored = true$/mu);
    for (const version of Object.values(lockfiles)) {
      assert.ok(stanza.includes(`${name}@${version}`), `comment must name ${name}@${version}`);
    }
    assert.match(stanza, /recheck 2027-01-05/u);
  });
}

test('the axios classification is limited to the locked release', () => {
  const document = JSON.parse(read('docker/axios-1.20.0.vex.json'));
  assert.equal(document.statements.length, 1);
  const [statement] = document.statements;
  assert.deepEqual(statement.vulnerability, {
    name: 'GHSA-6746-99mh-37fc',
    aliases: ['CVE-2026-139876'],
  });
  assert.equal(statement.status, 'not_affected');
  assert.equal(statement.justification, 'vulnerable_code_not_in_execute_path');
  assert.deepEqual(statement.products, [{ '@id': 'pkg:npm/axios@1.20.0' }]);
  assert.match(statement.impact_statement, /fetch adapter/u);
  assert.match(statement.impact_statement, /http adapter/u);
});

test('Grype loads the axios document without package or location ignore rules', () => {
  const policy = parse(read('.grype.yaml'));
  assert.deepEqual(policy['vex-documents'], [
    'docker/zlib-infback9.vex.json',
    'docker/axios-1.20.0.vex.json',
  ]);
  assert.equal(policy.ignore, undefined);
});
