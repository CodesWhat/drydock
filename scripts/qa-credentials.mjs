#!/usr/bin/env node
// Per-launch credentials for the QA stack (test/qa-compose.yml).
//
// The QA controller mounts the Docker socket and can run manual update
// actions, so its Basic accounts must not use passwords that are checked in.
// Every run draws fresh random passwords and prints them with their argon2id
// hashes in Drydock's `argon2id$memory$passes$parallelism$salt$hash` format.
//
//   eval "$(node scripts/qa-credentials.mjs)"                 # shell session
//   node scripts/qa-credentials.mjs --format=dotenv >> "$GITHUB_ENV"   # CI
//
// DD_QA_ADMIN_HASH, DD_QA_TOTP_HASH, DD_QA_VIEWER_HASH and DD_QA_OPERATOR_HASH
// feed the compose file. The matching *_PASSWORD values feed the Playwright
// suite (the viewer and operator pair drive roles.spec.ts).
// DD_QA_SESSION_SECRET and DD_QA_AGENT_SECRET feed test/qa-agent-test.yml.

import { argon2Sync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MEMORY_KIB = 19456;
const PASSES = 2;
const PARALLELISM = 4;
const SALT_BYTES = 16;
const HASH_BYTES = 64;
const PASSWORD_BYTES = 24;
const SECRET_BYTES = 32;

export const FORMATS = ['shell', 'dotenv'];

export function hashPassword(password) {
  const salt = randomBytes(SALT_BYTES);
  const hash = argon2Sync('argon2id', {
    message: password,
    nonce: salt,
    memory: MEMORY_KIB,
    passes: PASSES,
    parallelism: PARALLELISM,
    tagLength: HASH_BYTES,
  });
  return [
    'argon2id',
    MEMORY_KIB,
    PASSES,
    PARALLELISM,
    salt.toString('base64'),
    hash.toString('base64'),
  ].join('$');
}

function newAccount() {
  const password = randomBytes(PASSWORD_BYTES).toString('base64url');
  return { password, hash: hashPassword(password) };
}

export function generateCredentials() {
  const admin = newAccount();
  const totp = newAccount();
  const viewer = newAccount();
  const operator = newAccount();
  return {
    DD_QA_ADMIN_PASSWORD: admin.password,
    DD_QA_ADMIN_HASH: admin.hash,
    DD_QA_TOTP_PASSWORD: totp.password,
    DD_QA_TOTP_HASH: totp.hash,
    DD_QA_VIEWER_PASSWORD: viewer.password,
    DD_QA_VIEWER_HASH: viewer.hash,
    DD_QA_OPERATOR_PASSWORD: operator.password,
    DD_QA_OPERATOR_HASH: operator.hash,
    DD_QA_SESSION_SECRET: randomBytes(SECRET_BYTES).toString('base64url'),
    DD_QA_AGENT_SECRET: randomBytes(SECRET_BYTES).toString('base64url'),
  };
}

export function render(credentials, format) {
  if (!FORMATS.includes(format)) {
    throw new Error(`Unknown --format "${format}" (expected one of: ${FORMATS.join(', ')})`);
  }
  // Single quotes keep the `$` separators in the hashes from expanding on eval.
  // Base64 and base64url never contain a single quote.
  return Object.entries(credentials)
    .map(([key, value]) => (format === 'shell' ? `export ${key}='${value}'` : `${key}=${value}`))
    .join('\n')
    .concat('\n');
}

function parseFormat(argv) {
  const flag = argv.find((arg) => arg.startsWith('--format='));
  return flag ? flag.slice('--format='.length) : 'shell';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(render(generateCredentials(), parseFormat(process.argv.slice(2))));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
