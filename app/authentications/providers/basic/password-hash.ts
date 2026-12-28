/**
 * argon2id password hashing shared by the env-configured Basic provider and the
 * database-backed users store. Both read the same two encodings (PHC and the
 * Drydock `argon2id$m$t$p$salt$hash` form); new hashes are written as PHC.
 */
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

const DRYDOCK_ARGON2_HASH_PARTS = 6;
const PHC_ARGON2_HASH_PARTS = 6;
const PHC_ARGON2_VERSION = 19;
const MIN_SALT_SIZE = 16;
const MIN_HASH_SIZE = 32;
const MIN_ARGON2_MEMORY = 19456;
const MAX_ARGON2_MEMORY = 1048576;
const MIN_ARGON2_PASSES = 2;
const MAX_ARGON2_PASSES = 100;
const MIN_ARGON2_PARALLELISM = 1;
const MAX_ARGON2_PARALLELISM = 16;

interface ParsedArgon2Hash {
  memory: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  hash: Buffer;
}

interface Argon2Parameters {
  memory: number;
  passes: number;
  parallelism: number;
}

export function normalizeHash(rawHash: string): string {
  return rawHash.trim();
}

function parseBoundedInteger(raw: string, min: number, max: number): number | undefined {
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return isInRange(parsed, min, max) ? parsed : undefined;
}

function isInRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

function decodeBase64(raw: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) {
    return undefined;
  }

  const normalized = raw.replaceAll('-', '+').replaceAll('_', '/');
  const remainder = normalized.length % 4;
  // Padded input must fill whole quads; unpadded input can't leave a lone trailing character.
  if (normalized.includes('=') ? remainder !== 0 : remainder === 1) {
    return undefined;
  }

  return Buffer.from(normalized, 'base64');
}

function parseArgon2Parameters(
  rawMemory: string,
  rawPasses: string,
  rawParallelism: string,
): Argon2Parameters | undefined {
  const memory = parseBoundedInteger(rawMemory, MIN_ARGON2_MEMORY, MAX_ARGON2_MEMORY);
  const passes = parseBoundedInteger(rawPasses, MIN_ARGON2_PASSES, MAX_ARGON2_PASSES);
  const parallelism = parseBoundedInteger(
    rawParallelism,
    MIN_ARGON2_PARALLELISM,
    MAX_ARGON2_PARALLELISM,
  );

  if (memory === undefined || passes === undefined || parallelism === undefined) {
    return undefined;
  }

  return { memory, passes, parallelism };
}

// Entries sorted by key read m (memory), p (parallelism), t (passes). Exactly the three
// keys, once each, digits only: anything else (a missing, repeated or unknown key, an
// empty or non-numeric value) misses the pattern.
const PHC_ARGON2_SORTED_PARAMETERS = /^m=(\d+),p=(\d+),t=(\d+)$/;

function parsePhcArgon2Parameters(rawParameters: string): Argon2Parameters | undefined {
  const match = PHC_ARGON2_SORTED_PARAMETERS.exec(rawParameters.split(',').sort().join(','));
  if (!match) {
    return undefined;
  }

  const [, rawMemory, rawParallelism, rawPasses] = match;
  return parseArgon2Parameters(rawMemory, rawPasses, rawParallelism);
}

function hasMinArgon2Lengths(salt: Buffer, hash: Buffer): boolean {
  return salt.length >= MIN_SALT_SIZE && hash.length >= MIN_HASH_SIZE;
}

function parseArgon2Payload(
  params: Argon2Parameters | undefined,
  salt: Buffer | undefined,
  hash: Buffer | undefined,
): ParsedArgon2Hash | undefined {
  if (!params || !salt || !hash) {
    return undefined;
  }
  if (!hasMinArgon2Lengths(salt, hash)) {
    return undefined;
  }
  return { ...params, salt, hash };
}

function parseDrydockArgon2Hash(normalizedHash: string): ParsedArgon2Hash | undefined {
  const parts = normalizedHash.split('$');
  if (parts.length !== DRYDOCK_ARGON2_HASH_PARTS || parts[0] !== 'argon2id') {
    return undefined;
  }

  const params = parseArgon2Parameters(parts[1], parts[2], parts[3]);
  const salt = decodeBase64(parts[4]);
  const hash = decodeBase64(parts[5]);

  return parseArgon2Payload(params, salt, hash);
}

function parsePhcArgon2Hash(normalizedHash: string): ParsedArgon2Hash | undefined {
  const parts = normalizedHash.split('$');
  if (
    parts.length !== PHC_ARGON2_HASH_PARTS ||
    parts[0] !== '' ||
    parts[1] !== 'argon2id' ||
    parts[2] !== `v=${PHC_ARGON2_VERSION}`
  ) {
    return undefined;
  }

  const params = parsePhcArgon2Parameters(parts[3]);
  const salt = decodeBase64(parts[4]);
  const hash = decodeBase64(parts[5]);

  return parseArgon2Payload(params, salt, hash);
}

export function parseArgon2Hash(rawHash: string): ParsedArgon2Hash | undefined {
  const normalizedHash = normalizeHash(rawHash);
  return parseDrydockArgon2Hash(normalizedHash) ?? parsePhcArgon2Hash(normalizedHash);
}

function deriveArgon2Password(password: string, parsedHash: ParsedArgon2Hash): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message: password,
        nonce: parsedHash.salt,
        memory: parsedHash.memory,
        passes: parsedHash.passes,
        parallelism: parsedHash.parallelism,
        tagLength: parsedHash.hash.length,
      },
      (error, derived) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(derived);
      },
    );
  });
}

async function verifyArgon2Password(password: string, parsed: ParsedArgon2Hash): Promise<boolean> {
  try {
    const derived = await deriveArgon2Password(password, parsed);
    return timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}

export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  const parsed = parseArgon2Hash(encodedHash);
  return parsed ? verifyArgon2Password(password, parsed) : false;
}

const HASH_MEMORY = 65536;
const HASH_PASSES = 3;
const HASH_PARALLELISM = 4;
const HASH_SALT_BYTES = 16;
const HASH_TAG_BYTES = 32;

function toUnpaddedBase64(value: Buffer): string {
  return value.toString('base64').replaceAll('=', '');
}

/**
 * Hash a password as argon2id and return it in PHC format
 * (`$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>`), which `verifyPassword`
 * reads back.
 * @param password - the plaintext password
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(HASH_SALT_BYTES);
  const derived = await deriveArgon2Password(password, {
    memory: HASH_MEMORY,
    passes: HASH_PASSES,
    parallelism: HASH_PARALLELISM,
    salt,
    hash: Buffer.alloc(HASH_TAG_BYTES),
  });
  return `$argon2id$v=${PHC_ARGON2_VERSION}$m=${HASH_MEMORY},t=${HASH_PASSES},p=${HASH_PARALLELISM}$${toUnpaddedBase64(salt)}$${toUnpaddedBase64(derived)}`;
}
