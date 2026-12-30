import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

test('the infback9 classification is limited to the inspected Alpine zlib revision', () => {
  const document = JSON.parse(
    readFileSync(new URL('../docker/zlib-infback9.vex.json', import.meta.url), 'utf8'),
  );
  assert.equal(document.statements.length, 1);
  const [statement] = document.statements;
  assert.equal(statement.vulnerability.name, 'CVE-2026-4738');
  assert.equal(statement.status, 'not_affected');
  assert.equal(statement.justification, 'vulnerable_code_not_present');
  assert.deepEqual(statement.products, [{ '@id': 'pkg:apk/alpine/zlib@1.3.2-r1' }]);
  assert.match(statement.impact_statement, /contrib\/infback9/);
  assert.match(statement.impact_statement, /amd64/);
  assert.match(statement.impact_statement, /arm64/);
});

test('the httpd classification is limited to the inspected Alpine BusyBox revision', () => {
  const document = JSON.parse(
    readFileSync(new URL('../docker/busybox-httpd.vex.json', import.meta.url), 'utf8'),
  );
  assert.equal(document.statements.length, 1);
  const [statement] = document.statements;
  assert.equal(statement.vulnerability.name, 'CVE-2026-157324');
  assert.equal(statement.status, 'not_affected');
  assert.equal(statement.justification, 'vulnerable_code_not_present');
  assert.deepEqual(statement.products, [
    { '@id': 'pkg:apk/alpine/busybox@1.37.0-r35' },
    { '@id': 'pkg:apk/alpine/busybox-binsh@1.37.0-r35' },
    { '@id': 'pkg:apk/alpine/ssl_client@1.37.0-r35' },
  ]);
  assert.match(statement.impact_statement, /CVE-2026-157325/);
});

test('the RFC 3779 classification is limited to the Alpine OpenSSL revision', () => {
  const document = JSON.parse(
    readFileSync(new URL('../docker/openssl-rfc3779.vex.json', import.meta.url), 'utf8'),
  );
  assert.equal(document.statements.length, 1);
  const [statement] = document.statements;
  assert.equal(statement.vulnerability.name, 'CVE-2026-120664');
  assert.equal(statement.status, 'not_affected');
  assert.equal(statement.justification, 'vulnerable_code_not_in_execute_path');
  assert.deepEqual(statement.products, [
    { '@id': 'pkg:apk/alpine/openssl@3.5.10-r0' },
    { '@id': 'pkg:apk/alpine/libssl3@3.5.10-r0' },
    { '@id': 'pkg:apk/alpine/libcrypto3@3.5.10-r0' },
  ]);
  assert.match(statement.impact_statement, /Node\.js/);
});

test('Grype loads the scoped documents without package or location ignore rules', () => {
  const configuration = readFileSync(new URL('../.grype.yaml', import.meta.url), 'utf8');
  const policy = parse(configuration);
  assert.deepEqual(policy['vex-documents'], [
    'docker/zlib-infback9.vex.json',
    'docker/busybox-httpd.vex.json',
    'docker/openssl-rfc3779.vex.json',
  ]);
  assert.equal(policy.ignore, undefined);
});
