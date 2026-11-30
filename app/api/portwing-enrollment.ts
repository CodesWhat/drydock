/**
 * Controller side of Portwing first-start Edge enrollment (`dd:enroll`).
 *
 * An agent started with `ENROLL_CODE` and no key sends `hello.data.enroll =
 * { code, publicKey }`, signed with the key it just generated. The signature
 * is the proof of possession, so it is verified against `enroll.publicKey`
 * (portwing-ws.ts does that, in its normal signature step) rather than against
 * a registry row that does not exist yet.
 *
 * This module owns everything around that step:
 *
 *   beginEnrollment()   parse the block, refuse plaintext, rate limit, look the
 *                       code up and check its state. Spends nothing, so a hello
 *                       that later fails its signature or its agent-name check
 *                       cannot burn a valid code.
 *   commitEnrollment()  spend the code and register the key atomically, then
 *                       audit it.
 *
 * The code never appears in a log line, an error message or an audit row. Rows
 * and logs carry the non-secret `codeId` instead.
 */
import crypto from 'node:crypto';
import {
  getPortwingAllowInsecureEdgeUrl,
  getPortwingAllowInsecureEnrollment,
} from '../configuration/index.js';
import logger from '../log/index.js';
import {
  consumeEnrollmentCode,
  ENROLLMENT_CODE_PATTERN,
  type EnrollmentCodeRecord,
  lookupEnrollmentCode,
  takeNewlyExpiredEnrollmentCodes,
} from '../store/agent-enrollment-codes.js';
import type { AgentKeyRecord } from '../store/agent-keys.js';
import * as agentKeys from '../store/agent-keys.js';
import { getErrorMessage } from '../util/error.js';
import { recordAuditEvent } from './audit-events.js';

const log = logger.child({ component: 'portwing-enrollment' });

/** Capability the agent advertises in its hello and the controller echoes in `welcome`. */
export const ENROLL_CAPABILITY = 'dd:enroll';

/** Audit rows about enrollment codes are not about a container. */
export const ENROLLMENT_AUDIT_SENTINEL = 'agent-enrollment';

// The agent's contract for `enroll.code` and `enroll.publicKey`.
const ENROLL_CODE_MIN_LENGTH = 20;
const ENROLL_CODE_MAX_LENGTH = 128;
const ENROLL_CODE_CHARSET = /^[A-Za-z0-9_-]+$/;
const ED25519_RAW_KEY_BYTES = 32;
const ED25519_BASE64_LENGTH = 44;

/** Failed attempts allowed per client and per code id inside one window. */
export const ENROLL_ATTEMPT_LIMIT = 10;
export const ENROLL_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const ENROLL_LIMITER_MAX_TRACKED = 10_000;

/** How often lapsed codes are swept into the audit trail when nobody is looking. */
export const ENROLL_EXPIRY_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export interface EnrollRejection {
  /** The frame `code` the agent classifies on. */
  code: string;
  message: string;
  /** WebSocket close code. 1008 for a policy rejection, 1011 for our own failure. */
  closeCode: 1008 | 1011;
}

function reject(code: string, message: string, closeCode: 1008 | 1011 = 1008): EnrollRejection {
  return { code, message, closeCode };
}

export type ParsedEnrollBlock =
  | { ok: true; code: string; publicKey: Buffer; publicKeyBase64: string }
  | { ok: false; rejection: EnrollRejection };

/**
 * Validate the shape of `hello.data.enroll` without touching the store.
 * @param value - whatever the agent sent
 */
export function parseEnrollBlock(value: unknown): ParsedEnrollBlock {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, rejection: reject('enroll-code-invalid', 'Malformed enrollment block') };
  }
  const { code, publicKey } = value as { code?: unknown; publicKey?: unknown };
  if (
    typeof code !== 'string' ||
    code.length < ENROLL_CODE_MIN_LENGTH ||
    code.length > ENROLL_CODE_MAX_LENGTH ||
    !ENROLL_CODE_CHARSET.test(code)
  ) {
    return { ok: false, rejection: reject('enroll-code-invalid', 'Invalid enrollment code') };
  }
  if (typeof publicKey !== 'string' || publicKey.length !== ED25519_BASE64_LENGTH) {
    return { ok: false, rejection: reject('enroll-key-invalid', 'Invalid enrollment public key') };
  }
  const raw = Buffer.from(publicKey, 'base64');
  // Re-encoding catches non-canonical padding and stray characters Buffer skips.
  if (raw.length !== ED25519_RAW_KEY_BYTES || raw.toString('base64') !== publicKey) {
    return { ok: false, rejection: reject('enroll-key-invalid', 'Invalid enrollment public key') };
  }
  return { ok: true, code, publicKey: raw, publicKeyBase64: publicKey };
}

/**
 * Failed-attempt limiter for enrollment hellos: per client (IP) and per code
 * id. A failure is a hello that presented a code it could not prove it holds
 * (unknown code id or wrong secret). Entries are
 * bounded; at capacity the oldest is dropped so an attacker rotating sources
 * cannot grow the map, and only ever forgets old state.
 */
export class EnrollmentAttemptLimiter {
  private readonly byClient = new Map<string, number[]>();
  private readonly byCode = new Map<string, number[]>();

  constructor(
    private readonly limit = ENROLL_ATTEMPT_LIMIT,
    private readonly windowMs = ENROLL_ATTEMPT_WINDOW_MS,
    private readonly maxTracked = ENROLL_LIMITER_MAX_TRACKED,
  ) {}

  private recent(map: Map<string, number[]>, key: string, now: number): number[] {
    const kept = (map.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (kept.length === 0) {
      map.delete(key);
    } else {
      map.set(key, kept);
    }
    return kept;
  }

  isClientLimited(client: string, now = Date.now()): boolean {
    return this.recent(this.byClient, client, now).length >= this.limit;
  }

  isCodeLimited(codeId: string | undefined, now = Date.now()): boolean {
    return codeId !== undefined && this.recent(this.byCode, codeId, now).length >= this.limit;
  }

  recordFailure(client: string, codeId: string | undefined, now = Date.now()): void {
    this.add(this.byClient, client, now);
    if (codeId !== undefined) {
      this.add(this.byCode, codeId, now);
    }
  }

  private add(map: Map<string, number[]>, key: string, now: number): void {
    const kept = this.recent(map, key, now);
    kept.push(now);
    map.delete(key);
    map.set(key, kept);
    if (map.size > this.maxTracked) {
      map.delete(map.keys().next().value as string);
    }
  }

  clear(): void {
    this.byClient.clear();
    this.byCode.clear();
  }
}

const attemptLimiter = new EnrollmentAttemptLimiter();

/** Exposed for tests to reset the shared limiter. */
export function resetEnrollmentLimiterForTesting(): void {
  attemptLimiter.clear();
}

/** The key id a raw Ed25519 key derives to: hex(SHA-256(raw)[:8]). */
function deriveKeyId(raw: Buffer): string {
  return crypto.createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex');
}

/** Everything a successful beginEnrollment() hands back to the hello flow. */
export interface EnrollmentAttempt {
  codeId: string;
  /**
   * True when the key is already registered, so the hello is a normal one and
   * nothing is spent: a lost `welcome` retried with its spent code, or a key
   * that is active when a fresh code arrives.
   */
  keyRegistered: boolean;
  publicKey: Buffer;
  /** Label the key is registered under: the code's label. */
  label: string;
}

function rateLimited(): { ok: false; rejection: EnrollRejection } {
  return {
    ok: false,
    rejection: reject('enroll-rate-limited', 'Too many enrollment attempts. Retry later.'),
  };
}

export type BeginEnrollmentResult =
  | { ok: true; attempt: EnrollmentAttempt; keyRecord: AgentKeyRecord }
  | { ok: false; rejection: EnrollRejection };

/**
 * First half of an enrollment hello. Spends nothing.
 * @param input.enroll - `hello.data.enroll`
 * @param input.pubKeyId - `hello.data.pubKeyId`, already format-checked
 * @param input.secure - whether the upgrade request arrived over TLS
 * @param input.clientKey - rate-limit key for the caller (its address)
 * @param input.keyStore - the agent key registry
 * @param input.now
 */
export function beginEnrollment(input: {
  enroll: unknown;
  pubKeyId: string;
  secure: boolean;
  clientKey: string;
  keyStore: typeof agentKeys;
  now?: Date;
}): BeginEnrollmentResult {
  const now = input.now ?? new Date();
  const parsed = parseEnrollBlock(input.enroll);
  if ('rejection' in parsed) {
    return { ok: false, rejection: parsed.rejection };
  }

  if (!input.secure) {
    if (!(getPortwingAllowInsecureEnrollment() && getPortwingAllowInsecureEdgeUrl())) {
      return {
        ok: false,
        rejection: reject(
          'enroll-disabled',
          'Enrollment over a plaintext connection is disabled. Connect over https/wss, or set both DD_PORTWING_ALLOW_INSECURE_ENROLLMENT and DD_PORTWING_ALLOW_INSECURE_EDGE_URL on the controller for trusted local testing.',
        ),
      };
    }
    log.warn('Accepting an enrollment hello over a plaintext connection (insecure opt-ins set)');
  }

  const presentedCodeId = ENROLLMENT_CODE_PATTERN.exec(parsed.code)?.[1];
  const nowMs = now.getTime();
  if (attemptLimiter.isClientLimited(input.clientKey, nowMs)) {
    return rateLimited();
  }

  // A pubKeyId that does not match the key needs no secret to send, so it is
  // refused without counting against anyone.
  if (deriveKeyId(parsed.publicKey) !== input.pubKeyId) {
    return {
      ok: false,
      rejection: reject('enroll-key-invalid', 'pubKeyId does not match the enrollment public key'),
    };
  }

  auditExpiredEnrollmentCodes(now);
  const lookup = lookupEnrollmentCode(parsed.code, now);
  switch (lookup.kind) {
    case 'invalid':
      // Only a caller that cannot prove it holds the secret counts as a
      // failure. The per-code bucket stops further guesses at a code id but is
      // never consulted for a hello that presented the right secret, so
      // knowing a code id is not enough to lock its holder out.
      if (attemptLimiter.isCodeLimited(presentedCodeId, nowMs)) {
        return rateLimited();
      }
      attemptLimiter.recordFailure(input.clientKey, presentedCodeId, nowMs);
      return { ok: false, rejection: reject('enroll-code-invalid', 'Invalid enrollment code') };
    case 'expired':
      log.info({ codeId: lookup.codeId }, 'Enrollment hello presented an expired code');
      return { ok: false, rejection: reject('enroll-code-expired', 'Enrollment code has expired') };
    case 'revoked':
      log.info({ codeId: lookup.codeId }, 'Enrollment hello presented a revoked code');
      return { ok: false, rejection: reject('enroll-code-revoked', 'Enrollment code was revoked') };
    case 'consumed': {
      if (lookup.consumedKeyId !== input.pubKeyId) {
        log.info({ codeId: lookup.codeId }, 'Enrollment hello presented a code another key spent');
        return {
          ok: false,
          rejection: reject('enroll-code-used', 'Enrollment code was already used'),
        };
      }
      // A lost welcome: the same key is retrying. It is a normal hello for a
      // registered key, and a revoked key falls to unknown-key like any other.
      const existing = input.keyStore.getKey(input.pubKeyId);
      if (!existing) {
        return { ok: false, rejection: reject('unknown-key', 'Unknown or revoked key') };
      }
      return {
        ok: true,
        attempt: {
          codeId: lookup.codeId,
          keyRegistered: true,
          publicKey: parsed.publicKey,
          label: existing.label,
        },
        keyRecord: existing,
      };
    }
    default: {
      // The key is already active (the welcome was lost and the operator
      // minted a second code). Following the agent's "retry with a fresh code"
      // hint can never succeed otherwise, so it is a normal hello and the new
      // code is left unspent.
      const active = input.keyStore.getKey(input.pubKeyId);
      if (active) {
        if (active.pubkey !== parsed.publicKeyBase64) {
          return {
            ok: false,
            rejection: reject('enroll-key-invalid', 'This key is already registered'),
          };
        }
        return {
          ok: true,
          attempt: {
            codeId: lookup.codeId,
            keyRegistered: true,
            publicKey: parsed.publicKey,
            label: active.label,
          },
          keyRecord: active,
        };
      }
      return {
        ok: true,
        attempt: {
          codeId: lookup.codeId,
          keyRegistered: false,
          publicKey: parsed.publicKey,
          label: lookup.label,
        },
        keyRecord: {
          keyId: input.pubKeyId,
          pubkey: parsed.publicKeyBase64,
          label: lookup.label,
          createdAt: now.toISOString(),
          revokedAt: null,
        },
      };
    }
  }
}

/**
 * Second half: spend the code and register the key in one transaction, after
 * the hello has passed its signature and agent-name checks. A no-op for an
 * idempotent retry, whose key is already registered.
 * @param input.attempt - from beginEnrollment()
 * @param input.pubKeyId
 * @param input.agentName - the name the key is binding
 * @param input.keyStore
 * @param input.clientKey
 * @returns undefined on success, otherwise the rejection to send
 */
export function commitEnrollment(input: {
  attempt: EnrollmentAttempt;
  pubKeyId: string;
  agentName: string;
  keyStore: typeof agentKeys;
  clientKey: string;
}): EnrollRejection | undefined {
  const { attempt } = input;
  if (attempt.keyRegistered) {
    return undefined;
  }
  try {
    const result = consumeEnrollmentCode({
      codeId: attempt.codeId,
      keyId: input.pubKeyId,
      agentName: input.agentName,
      register: () => {
        input.keyStore.addKey(attempt.publicKey, attempt.label);
      },
    });
    if ('reason' in result) {
      attemptLimiter.recordFailure(input.clientKey, attempt.codeId);
      return result.reason === 'invalid'
        ? reject('enroll-code-invalid', 'Invalid enrollment code')
        : reject(`enroll-code-${result.reason}`, `Enrollment code is ${result.reason}`);
    }
  } catch (error: unknown) {
    if (error instanceof agentKeys.AgentKeyConflictError) {
      attemptLimiter.recordFailure(input.clientKey, attempt.codeId);
      return reject('enroll-key-invalid', 'This key is already registered');
    }
    log.error({ codeId: attempt.codeId }, `Enrollment commit failed: ${getErrorMessage(error)}`);
    return reject('internal-error', 'could not complete enrollment', 1011);
  }
  recordEnrollmentCodeConsumedAuditEvent(attempt.codeId, input.agentName, input.pubKeyId);
  return undefined;
}

export function recordEnrollmentCodeCreatedAuditEvent(
  record: EnrollmentCodeRecord,
  createdBy: string,
): void {
  recordAuditEvent({
    action: 'agent-enroll-code-created',
    status: 'success',
    containerName: ENROLLMENT_AUDIT_SENTINEL,
    details: `Minted enrollment code ${record.codeId}; label=${record.label}; by=${createdBy}; expires=${record.expiresAt}`,
  });
}

export function recordEnrollmentCodeRevokedAuditEvent(
  record: EnrollmentCodeRecord,
  revokedBy: string,
): void {
  recordAuditEvent({
    action: 'agent-enroll-code-revoked',
    status: 'success',
    containerName: ENROLLMENT_AUDIT_SENTINEL,
    details: `Revoked enrollment code ${record.codeId}; label=${record.label}; by=${revokedBy}`,
  });
}

export function recordEnrollmentCodeConsumedAuditEvent(
  codeId: string,
  agentName: string,
  keyId: string,
): void {
  recordAuditEvent({
    action: 'agent-enroll-code-consumed',
    status: 'success',
    containerName: ENROLLMENT_AUDIT_SENTINEL,
    details: `Enrollment code ${codeId} used; agent=${agentName}; keyId=${keyId}`,
  });
}

/**
 * Write one audit row for each code that lapsed unspent since the last sweep.
 * @param now
 * @returns how many rows were written
 */
export function auditExpiredEnrollmentCodes(now: Date = new Date()): number {
  const lapsed = takeNewlyExpiredEnrollmentCodes(now);
  for (const record of lapsed) {
    recordAuditEvent({
      action: 'agent-enroll-code-expired',
      status: 'info',
      containerName: ENROLLMENT_AUDIT_SENTINEL,
      details: `Enrollment code ${record.codeId} expired unused; label=${record.label}; expired=${record.expiresAt}`,
    });
  }
  return lapsed.length;
}

let expirySweepTimer: ReturnType<typeof setInterval> | undefined;

/** Audit lapsed codes on a timer so an expiry is recorded even if nobody lists or enrolls. */
export function startEnrollmentExpirySweeper(): void {
  if (expirySweepTimer !== undefined) {
    return;
  }
  expirySweepTimer = setInterval(() => {
    try {
      auditExpiredEnrollmentCodes();
    } catch (error: unknown) {
      log.warn(`Enrollment code expiry sweep failed: ${getErrorMessage(error)}`);
    }
  }, ENROLL_EXPIRY_SWEEP_INTERVAL_MS);
  expirySweepTimer.unref();
}

export function stopEnrollmentExpirySweeper(): void {
  if (expirySweepTimer !== undefined) {
    clearInterval(expirySweepTimer);
    expirySweepTimer = undefined;
  }
}
