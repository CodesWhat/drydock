import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { argon2Sync, timingSafeEqual } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./qa-credentials.mjs', import.meta.url));

function generate(format) {
  const args = format ? [SCRIPT, `--format=${format}`] : [SCRIPT];
  return execFileSync(process.execPath, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function parseDotenv(output) {
  const values = {};
  for (const line of output.split('\n')) {
    if (!line) continue;
    const index = line.indexOf('=');
    values[line.slice(0, index)] = line.slice(index + 1);
  }
  return values;
}

function verifies(password, drydockHash) {
  const [scheme, memory, passes, parallelism, salt, hash] = drydockHash.split('$');
  assert.equal(scheme, 'argon2id');
  const expected = Buffer.from(hash, 'base64');
  const derived = argon2Sync('argon2id', {
    message: password,
    nonce: Buffer.from(salt, 'base64'),
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    tagLength: expected.length,
  });
  return timingSafeEqual(derived, expected);
}

const KEYS = [
  'DD_QA_ADMIN_PASSWORD',
  'DD_QA_ADMIN_HASH',
  'DD_QA_TOTP_PASSWORD',
  'DD_QA_TOTP_HASH',
  'DD_QA_VIEWER_PASSWORD',
  'DD_QA_VIEWER_HASH',
  'DD_QA_OPERATOR_PASSWORD',
  'DD_QA_OPERATOR_HASH',
  'DD_QA_SESSION_SECRET',
  'DD_QA_AGENT_SECRET',
];

test('two QA launches get different credentials', () => {
  const first = parseDotenv(generate('dotenv'));
  const second = parseDotenv(generate('dotenv'));
  for (const key of KEYS) {
    assert.ok(first[key], `${key} is emitted`);
    assert.notEqual(first[key], second[key], `${key} differs between launches`);
  }
});

test('passwords are not the fixed values the QA stack used to ship', () => {
  const values = parseDotenv(generate('dotenv'));
  for (const key of [
    'DD_QA_ADMIN_PASSWORD',
    'DD_QA_TOTP_PASSWORD',
    'DD_QA_VIEWER_PASSWORD',
    'DD_QA_OPERATOR_PASSWORD',
  ]) {
    assert.ok(values[key].length >= 24, `${key} has enough length`);
    assert.notEqual(values[key], 'admin');
    assert.notEqual(values[key], 'totp-e2e-password');
  }
  assert.notEqual(values.DD_QA_ADMIN_PASSWORD, values.DD_QA_TOTP_PASSWORD);
});

test('each emitted hash verifies only its own password', () => {
  const values = parseDotenv(generate('dotenv'));
  assert.ok(verifies(values.DD_QA_ADMIN_PASSWORD, values.DD_QA_ADMIN_HASH));
  assert.ok(verifies(values.DD_QA_TOTP_PASSWORD, values.DD_QA_TOTP_HASH));
  assert.ok(verifies(values.DD_QA_VIEWER_PASSWORD, values.DD_QA_VIEWER_HASH));
  assert.ok(verifies(values.DD_QA_OPERATOR_PASSWORD, values.DD_QA_OPERATOR_HASH));
  assert.ok(!verifies('admin', values.DD_QA_ADMIN_HASH));
  assert.ok(!verifies(values.DD_QA_TOTP_PASSWORD, values.DD_QA_ADMIN_HASH));
});

test('shell format single-quotes values so the hash dollar signs survive eval', () => {
  const output = generate();
  const evaluated = execFileSync(
    'bash',
    ['-c', 'eval "$1"; printf "%s" "$DD_QA_ADMIN_HASH"', 'bash', output],
    { encoding: 'utf8' },
  );
  assert.match(evaluated, /^argon2id\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/u);
});

test('rejects an unknown output format', () => {
  assert.throws(() => generate('json'), /format/u);
});
