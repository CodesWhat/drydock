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

function parsePositiveInteger(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  // Stryker disable next-line ConditionalExpression,LogicalOperator,EqualityOperator,BlockStatement: zero and unsafe integers are still rejected by the isInRange bounds check in parseArgon2Parameters (every minimum is at least 1, every maximum is far below 2^53)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

function isInRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

function decodeBase64(raw: string): Buffer | undefined {
  // Stryker disable next-line ConditionalExpression,BlockStatement: the character-class regex below needs at least one character, so it rejects the empty string too
  if (raw.length === 0) {
    return undefined;
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) {
    return undefined;
  }

  const normalized = raw.replaceAll('-', '+').replaceAll('_', '/');
  const firstPaddingIndex = normalized.indexOf('=');
  if (firstPaddingIndex !== -1) {
    // Stryker disable next-line Regex: the character-class regex above already limits everything after the first '=' to at most two more '=', so the tail check can never fail
    if (!/^=+$/.test(normalized.substring(firstPaddingIndex)) || normalized.length % 4 !== 0) {
      return undefined;
    }
  } else if (normalized.length % 4 === 1) {
    return undefined;
  }

  // Stryker disable ConditionalExpression,EqualityOperator,UnaryOperator,ArithmeticOperator,StringLiteral: Buffer.from(..., 'base64') decodes unpadded and padded input identically, so how the padding is built never changes the decoded bytes
  const padded =
    firstPaddingIndex === -1
      ? normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=')
      : normalized;
  // Stryker restore ConditionalExpression,EqualityOperator,UnaryOperator,ArithmeticOperator,StringLiteral
  const decoded = Buffer.from(padded, 'base64');
  // Stryker disable next-line ConditionalExpression,BlockStatement: input that passed the checks above always has at least two base64 characters, which decode to at least one byte
  if (decoded.length === 0) {
    return undefined;
  }

  return decoded;
}

function parseArgon2Parameters(
  rawMemory: string,
  rawPasses: string,
  rawParallelism: string,
): Argon2Parameters | undefined {
  const memory = parsePositiveInteger(rawMemory);
  const passes = parsePositiveInteger(rawPasses);
  const parallelism = parsePositiveInteger(rawParallelism);

  // Stryker disable next-line ConditionalExpression,LogicalOperator,BlockStatement: an undefined value fails every comparison in isInRange below, which returns undefined just the same
  if (memory === undefined || passes === undefined || parallelism === undefined) {
    return undefined;
  }

  if (!isInRange(memory, MIN_ARGON2_MEMORY, MAX_ARGON2_MEMORY)) {
    return undefined;
  }
  if (!isInRange(passes, MIN_ARGON2_PASSES, MAX_ARGON2_PASSES)) {
    return undefined;
  }
  if (!isInRange(parallelism, MIN_ARGON2_PARALLELISM, MAX_ARGON2_PARALLELISM)) {
    return undefined;
  }

  return { memory, passes, parallelism };
}

// m=memory, t=time/passes, p=parallelism
const PHC_ARGON2_PARAMETER_KEYS = ['m', 't', 'p'] as const;
type PhcArgon2ParameterKey = (typeof PHC_ARGON2_PARAMETER_KEYS)[number];

function isPhcArgon2ParameterKey(key: string): key is PhcArgon2ParameterKey {
  return PHC_ARGON2_PARAMETER_KEYS.includes(key as PhcArgon2ParameterKey);
}

function parsePhcArgon2ParameterEntry(
  entry: string,
): { key: PhcArgon2ParameterKey; value: string } | undefined {
  const parts = entry.split('=');
  if (parts.length !== 2) {
    return undefined;
  }

  const [key, value] = parts;
  // Stryker disable next-line ConditionalExpression: split('=') with exactly two parts always yields a defined value, so only the key test can reject
  if (value === undefined || !isPhcArgon2ParameterKey(key)) {
    return undefined;
  }

  return { key, value };
}

function parsePhcArgon2Parameters(rawParameters: string): Argon2Parameters | undefined {
  const entries = rawParameters.split(',');
  // Stryker disable next-line ConditionalExpression,BlockStatement: with only keys m, t and p allowed and duplicates rejected, any entry count other than three leaves a key unset and fails the check below
  if (entries.length !== PHC_ARGON2_PARAMETER_KEYS.length) {
    return undefined;
  }

  const parameters: Partial<Record<PhcArgon2ParameterKey, string>> = {};

  for (const entry of entries) {
    const parsed = parsePhcArgon2ParameterEntry(entry);
    if (!parsed) {
      return undefined;
    }

    // Stryker disable next-line ConditionalExpression,BlockStatement: three entries with a repeated key leave another key unset, which the check after the loop rejects
    if (parameters[parsed.key] !== undefined) {
      return undefined;
    }

    parameters[parsed.key] = parsed.value;
  }

  const rawMemory = parameters.m;
  const rawPasses = parameters.t;
  const rawParallelism = parameters.p;
  // Stryker disable next-line ConditionalExpression,LogicalOperator,BlockStatement: a missing or empty value fails the digits-only test in parsePositiveInteger, so parseArgon2Parameters rejects it anyway
  if (!rawMemory || !rawPasses || !rawParallelism) {
    return undefined;
  }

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

async function verifyArgon2Password(password: string, encodedHash: string): Promise<boolean> {
  const parsed = parseArgon2Hash(encodedHash);
  // Stryker disable ConditionalExpression,BlockStatement,BooleanLiteral: unreachable, verifyPassword is the only caller and parses the hash before dispatching here
  /* v8 ignore next 3 -- verifyPassword validates the normalized hash before dispatch. */
  if (!parsed) {
    return false;
  }
  // Stryker restore ConditionalExpression,BlockStatement,BooleanLiteral

  try {
    const derived = await deriveArgon2Password(password, parsed);
    return timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}

export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  const normalizedHash = normalizeHash(encodedHash);
  return parseArgon2Hash(normalizedHash) ? verifyArgon2Password(password, normalizedHash) : false;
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
