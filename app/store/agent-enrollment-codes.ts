/**
 * Portwing edge enrollment code store (`dd:enroll`, controller side).
 *
 * An admin mints a single-use code, hands it to a new agent as `ENROLL_CODE`,
 * and the agent registers a key it generated itself on its first Edge hello.
 * Backed by the `agent_enrollment_codes` table.
 *
 * The code is `dde_<codeId>_<secret>`: `dde_` is a fixed prefix for secret
 * scanners, `codeId` is 12 lowercase hex characters (the non-secret lookup key
 * the UI and audit log show), and `secret` is 16 random bytes (128 bits) as 22
 * base64url characters. The whole string fits the agent's 20..128 character,
 * `[A-Za-z0-9_-]` code contract. Only `base64(sha256(secret))` is persisted, so
 * the plaintext exists once, in the return value of mintEnrollmentCode().
 * SHA-256 is enough for the same reason it is for API keys: the secret is 128
 * random bits, so a slow KDF would add nothing.
 *
 * Verification is two steps on purpose. lookupEnrollmentCode() proves the
 * secret (constant-time compare) and reports the code's state without touching
 * it, so a hello with a bad signature or a taken agent name cannot burn a valid
 * code. consumeEnrollmentCode() then spends it with one conditional UPDATE in
 * the same transaction that registers the agent key, so two concurrent hellos
 * with the same code cannot both win and a key conflict rolls the spend back.
 *
 * The code is never logged here or by callers: log `codeId` instead.
 */
import crypto from 'node:crypto';
import logger from '../log/index.js';
import { daysToMs } from '../model/maturity-policy.js';
import type { Database, Row } from './db/driver.js';

const log = logger.child({ component: 'store.agent-enrollment-codes' });

export const ENROLLMENT_CODE_PREFIX = 'dde_';
/** 6 random bytes rendered as 12 lowercase hex characters. */
export const ENROLLMENT_CODE_ID_BYTES = 6;
/** 16 random bytes: the 128-bit floor the contract asks for. */
export const ENROLLMENT_CODE_SECRET_BYTES = 16;
/** The shape a well-formed code has. */
export const ENROLLMENT_CODE_PATTERN = /^dde_([0-9a-f]{12})_([A-Za-z0-9_-]{22})$/;
export const ENROLLMENT_CODE_DEFAULT_TTL_HOURS = 24;
export const ENROLLMENT_CODE_MAX_TTL_HOURS = 24 * 7;
export const ENROLLMENT_CODE_LABEL_MAX_LENGTH = 64;
/** Unspent codes an admin can hold at once, so the table cannot grow without bound. */
export const ENROLLMENT_CODE_MAX_PENDING = 100;
/** Spent, revoked and expired rows stay readable for the audit trail, then go. */
export const ENROLLMENT_CODE_RETENTION_DAYS = 90;

const CODE_ID_ATTEMPTS = 5;
const HOUR_MS = 60 * 60 * 1000;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export type EnrollmentCodeStatus = 'pending' | 'consumed' | 'expired' | 'revoked';

export interface EnrollmentCodeRecord {
  /** 12 lowercase hex: primary key, safe to log and to show in the UI. */
  codeId: string;
  label: string;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  status: EnrollmentCodeStatus;
  revokedAt?: string;
  revokedBy?: string;
  consumedAt?: string;
  consumedKeyId?: string;
  consumedAgentName?: string;
}

export interface MintEnrollmentCodeInput {
  label: string;
  /** Lifetime in hours: more than 0, at most 168. Defaults to 24. */
  ttlHours?: number;
  /** `user:<username>`; recorded on the row and in the audit trail. */
  createdBy: string;
  now?: Date;
}

export interface MintedEnrollmentCode {
  record: EnrollmentCodeRecord;
  /** The full `dde_...` code. This is the only copy that will ever exist. */
  code: string;
}

/** Input the caller can fix: a bad label or lifetime. The API answers 400. */
export class EnrollmentCodeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnrollmentCodeValidationError';
  }
}

/** Too many unspent codes. The API answers 409. */
export class EnrollmentCodeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnrollmentCodeLimitError';
  }
}

export type EnrollmentCodeLookup =
  | { kind: 'invalid' }
  | { kind: 'usable'; codeId: string; label: string }
  | { kind: 'expired'; codeId: string }
  | { kind: 'revoked'; codeId: string }
  | { kind: 'consumed'; codeId: string; consumedKeyId: string };

export type EnrollmentCodeRevocation =
  | { status: 'revoked'; record: EnrollmentCodeRecord }
  | { status: 'not-found' }
  | { status: 'not-revocable' };

export type EnrollmentCodeConsumeResult =
  | { ok: true }
  | { ok: false; reason: 'invalid' | 'expired' | 'revoked' | 'used' };

let db: Database | undefined;

/**
 * Wire the store to the shared SQLite database. Schema creation is the
 * migration runner's job; this only captures the handle.
 * @param database
 */
export function createCollections(database: Database): void {
  db = database;
}

function requireDb(): Database {
  if (!db) {
    throw new Error('agent-enrollment-codes collection not initialized');
  }
  return db;
}

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('base64');
}

function statusOf(row: Row, nowIso: string): EnrollmentCodeStatus {
  if (row.consumed_at !== null) {
    return 'consumed';
  }
  if (row.revoked_at !== null) {
    return 'revoked';
  }
  return String(row.expires_at) <= nowIso ? 'expired' : 'pending';
}

function rowToRecord(row: Row, nowIso: string): EnrollmentCodeRecord {
  return {
    codeId: String(row.code_id),
    label: String(row.label),
    createdAt: String(row.created_at),
    createdBy: String(row.created_by),
    expiresAt: String(row.expires_at),
    status: statusOf(row, nowIso),
    ...(row.revoked_at !== null ? { revokedAt: String(row.revoked_at) } : {}),
    ...(row.revoked_by !== null ? { revokedBy: String(row.revoked_by) } : {}),
    ...(row.consumed_at !== null ? { consumedAt: String(row.consumed_at) } : {}),
    ...(row.consumed_key_id !== null ? { consumedKeyId: String(row.consumed_key_id) } : {}),
    ...(row.consumed_agent_name !== null
      ? { consumedAgentName: String(row.consumed_agent_name) }
      : {}),
  };
}

function validateLabel(label: unknown): string {
  if (typeof label !== 'string' || label.trim().length === 0) {
    throw new EnrollmentCodeValidationError('label must be a non-empty string');
  }
  const trimmed = label.trim();
  if (trimmed.length > ENROLLMENT_CODE_LABEL_MAX_LENGTH) {
    throw new EnrollmentCodeValidationError(
      `label must be at most ${ENROLLMENT_CODE_LABEL_MAX_LENGTH} characters`,
    );
  }
  if (CONTROL_CHARACTERS.test(trimmed)) {
    throw new EnrollmentCodeValidationError('label must not contain control characters');
  }
  return trimmed;
}

function validateTtlHours(ttlHours: unknown): number {
  if (ttlHours === undefined) {
    return ENROLLMENT_CODE_DEFAULT_TTL_HOURS;
  }
  if (
    typeof ttlHours !== 'number' ||
    !Number.isFinite(ttlHours) ||
    ttlHours <= 0 ||
    ttlHours > ENROLLMENT_CODE_MAX_TTL_HOURS
  ) {
    throw new EnrollmentCodeValidationError(
      `expiresInHours must be more than 0 and at most ${ENROLLMENT_CODE_MAX_TTL_HOURS} (7 days)`,
    );
  }
  return ttlHours;
}

function countPending(database: Database, nowIso: string): number {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS pending FROM agent_enrollment_codes
       WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    )
    .get(nowIso);
  return Number((row as Row).pending);
}

/**
 * Mint a code. The returned plaintext is the only copy: store it nowhere.
 * @param input
 */
export function mintEnrollmentCode(input: MintEnrollmentCodeInput): MintedEnrollmentCode {
  const database = requireDb();
  const label = validateLabel(input.label);
  const ttlHours = validateTtlHours(input.ttlHours);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  pruneEnrollmentCodes({ now });
  if (countPending(database, nowIso) >= ENROLLMENT_CODE_MAX_PENDING) {
    throw new EnrollmentCodeLimitError(
      `At most ${ENROLLMENT_CODE_MAX_PENDING} enrollment codes can be pending at once. Revoke unused ones first.`,
    );
  }

  const secret = crypto.randomBytes(ENROLLMENT_CODE_SECRET_BYTES).toString('base64url');
  const expiresAt = new Date(now.getTime() + ttlHours * HOUR_MS).toISOString();
  for (let attempt = 0; attempt < CODE_ID_ATTEMPTS; attempt += 1) {
    const codeId = crypto.randomBytes(ENROLLMENT_CODE_ID_BYTES).toString('hex');
    if (database.prepare('SELECT 1 FROM agent_enrollment_codes WHERE code_id = ?').get(codeId)) {
      continue;
    }
    database
      .prepare(
        `INSERT INTO agent_enrollment_codes
           (code_id, code_hash, label, created_at, created_by, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(codeId, hashSecret(secret), label, nowIso, input.createdBy, expiresAt);
    log.info({ codeId, label, expiresAt }, 'Minted agent enrollment code');
    return {
      record: {
        codeId,
        label,
        createdAt: nowIso,
        createdBy: input.createdBy,
        expiresAt,
        status: 'pending',
      },
      code: `${ENROLLMENT_CODE_PREFIX}${codeId}_${secret}`,
    };
  }
  /* v8 ignore next 2 -- five collisions in a 48-bit id space is not reachable */
  throw new Error('Could not allocate an enrollment code id');
}

/**
 * Every code, newest first, with its state as of `now`. Never includes a secret.
 * @param now
 */
export function listEnrollmentCodes(now: Date = new Date()): EnrollmentCodeRecord[] {
  if (!db) {
    return [];
  }
  const nowIso = now.toISOString();
  return db
    .prepare('SELECT * FROM agent_enrollment_codes ORDER BY created_at DESC, code_id')
    .all()
    .map((row) => rowToRecord(row, nowIso));
}

/**
 * Revoke an unspent code.
 * @param codeId
 * @param revokedBy - `user:<username>`
 * @param now
 * @returns `not-found` for an unknown id, `not-revocable` when it was already
 * spent or revoked
 */
export function revokeEnrollmentCode(
  codeId: string,
  revokedBy: string,
  now: Date = new Date(),
): EnrollmentCodeRevocation {
  const database = requireDb();
  const result = database
    .prepare(
      `UPDATE agent_enrollment_codes SET revoked_at = ?, revoked_by = ?
       WHERE code_id = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    )
    .run(now.toISOString(), revokedBy, codeId);
  const row = database
    .prepare('SELECT * FROM agent_enrollment_codes WHERE code_id = ?')
    .get(codeId);
  if (!row) {
    return { status: 'not-found' };
  }
  if (result.changes === 0) {
    return { status: 'not-revocable' };
  }
  log.info({ codeId }, 'Revoked agent enrollment code');
  return { status: 'revoked', record: rowToRecord(row, now.toISOString()) };
}

/**
 * Check a presented code without spending it. A code that is malformed, unknown
 * or fails the constant-time secret compare is `invalid`, and the three look
 * identical to the caller.
 * @param code - the string an agent sent as `enroll.code`
 * @param now
 */
export function lookupEnrollmentCode(code: string, now: Date = new Date()): EnrollmentCodeLookup {
  const parsed = ENROLLMENT_CODE_PATTERN.exec(code);
  if (!parsed || !db) {
    return { kind: 'invalid' };
  }
  const [, codeId, secret] = parsed;
  const row = db.prepare('SELECT * FROM agent_enrollment_codes WHERE code_id = ?').get(codeId);
  // Hash even when the row is missing so the two paths do the same work.
  const presented = Buffer.from(hashSecret(secret));
  const stored = Buffer.from(row ? String(row.code_hash) : '');
  const secretMatches =
    stored.length === presented.length && crypto.timingSafeEqual(presented, stored);
  if (!row || !secretMatches) {
    return { kind: 'invalid' };
  }
  switch (statusOf(row, now.toISOString())) {
    case 'consumed':
      return {
        kind: 'consumed',
        codeId,
        consumedKeyId: String(row.consumed_key_id),
      };
    case 'revoked':
      return { kind: 'revoked', codeId };
    case 'expired':
      return { kind: 'expired', codeId };
    default:
      return { kind: 'usable', codeId, label: String(row.label) };
  }
}

/**
 * Spend a code and run `register` (the agent key insert) in one transaction.
 * The conditional UPDATE is the atomic gate: of any number of concurrent
 * callers exactly one sees `changes === 1`. If `register` throws, the spend is
 * rolled back and the error propagates, so a key conflict never burns a code.
 * @param input.codeId - from a prior lookupEnrollmentCode() that returned usable
 * @param input.keyId - the key the agent enrolled
 * @param input.agentName - the name that key is binding
 * @param input.register - inserts the agent key; runs inside the transaction
 * @param input.now
 */
export function consumeEnrollmentCode(input: {
  codeId: string;
  keyId: string;
  agentName: string;
  register: () => void;
  now?: Date;
}): EnrollmentCodeConsumeResult {
  const database = requireDb();
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return database.transaction((): EnrollmentCodeConsumeResult => {
    const spent = database
      .prepare(
        `UPDATE agent_enrollment_codes
         SET consumed_at = ?, consumed_key_id = ?, consumed_agent_name = ?
         WHERE code_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      )
      .run(nowIso, input.keyId, input.agentName, input.codeId, nowIso);
    if (spent.changes !== 1) {
      const row = database
        .prepare('SELECT * FROM agent_enrollment_codes WHERE code_id = ?')
        .get(input.codeId);
      if (!row) {
        return { ok: false, reason: 'invalid' };
      }
      const status = statusOf(row, nowIso);
      return {
        ok: false,
        reason: status === 'consumed' ? 'used' : (status as 'expired' | 'revoked'),
      };
    }
    input.register();
    return { ok: true };
  });
}

/**
 * Mark every code that lapsed unspent and has not been audited yet, and return
 * them so the caller can write the expiry audit rows. Each code is returned
 * exactly once.
 * @param now
 */
export function takeNewlyExpiredEnrollmentCodes(now: Date = new Date()): EnrollmentCodeRecord[] {
  if (!db) {
    return [];
  }
  const database = db;
  const nowIso = now.toISOString();
  return database.transaction(() => {
    const rows = database
      .prepare(
        `SELECT * FROM agent_enrollment_codes
         WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at <= ?
           AND expiry_recorded_at IS NULL`,
      )
      .all(nowIso);
    const mark = database.prepare(
      'UPDATE agent_enrollment_codes SET expiry_recorded_at = ? WHERE code_id = ?',
    );
    for (const row of rows) {
      mark.run(nowIso, String(row.code_id));
    }
    return rows.map((row) => rowToRecord(row, nowIso));
  });
}

/**
 * Drop spent, revoked and expired rows past the retention window and return how
 * many went. Rows whose timestamp cannot be parsed are kept rather than guessed at.
 * @param options
 */
export function pruneEnrollmentCodes(options: { retentionDays?: number; now?: Date } = {}): number {
  if (!db) {
    return 0;
  }
  const database = db;
  const cutoffMs =
    (options.now ?? new Date()).getTime() -
    daysToMs(options.retentionDays ?? ENROLLMENT_CODE_RETENTION_DAYS);
  const stale = database
    .prepare(
      `SELECT code_id, COALESCE(consumed_at, revoked_at, expires_at) AS ended_at
       FROM agent_enrollment_codes
       WHERE consumed_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at <= ?`,
    )
    .all(new Date(cutoffMs).toISOString())
    .filter((row) => {
      const endedMs = Date.parse(String(row.ended_at));
      return !Number.isNaN(endedMs) && endedMs < cutoffMs;
    });
  const remove = database.prepare('DELETE FROM agent_enrollment_codes WHERE code_id = ?');
  for (const row of stale) {
    remove.run(String(row.code_id));
  }
  return stale.length;
}
