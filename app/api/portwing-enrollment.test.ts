/**
 * Tests for the controller side of Portwing enrollment (portwing-enrollment.ts).
 * Real Ed25519 keys, real in-memory stores.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import * as enrollmentCodes from '../store/agent-enrollment-codes.js';
import * as agentKeys from '../store/agent-keys.js';
import type { Database } from '../store/db/driver.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import {
  auditExpiredEnrollmentCodes,
  beginEnrollment,
  commitEnrollment,
  ENROLL_ATTEMPT_LIMIT,
  ENROLL_ATTEMPT_WINDOW_MS,
  ENROLL_EXPIRY_SWEEP_INTERVAL_MS,
  EnrollmentAttemptLimiter,
  parseEnrollBlock,
  recordEnrollmentCodeConsumedAuditEvent,
  recordEnrollmentCodeCreatedAuditEvent,
  recordEnrollmentCodeRevokedAuditEvent,
  resetEnrollmentLimiterForTesting,
  startEnrollmentExpirySweeper,
  stopEnrollmentExpirySweeper,
} from './portwing-enrollment.js';

const { mockRecordAuditEvent, mockAllowEnrollment, mockAllowEdgeUrl, mockLog } = vi.hoisted(() => ({
  mockRecordAuditEvent: vi.fn(),
  mockAllowEnrollment: vi.fn(() => false),
  mockAllowEdgeUrl: vi.fn(() => false),
  mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));
vi.mock('../configuration/index.js', () => ({
  getPortwingAllowInsecureEnrollment: mockAllowEnrollment,
  getPortwingAllowInsecureEdgeUrl: mockAllowEdgeUrl,
}));
vi.mock('../log/index.js', () => ({ default: { child: vi.fn(() => mockLog) } }));

function newKey() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
  return {
    raw,
    base64: raw.toString('base64'),
    keyId: createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex'),
  };
}

const T0 = new Date('2026-11-29T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const FORGED_TAIL = 'AAAAAAAAAAAAAAAAAAAAAA';
let db: Database;

function begin(
  code: string,
  key = newKey(),
  overrides: Partial<Parameters<typeof beginEnrollment>[0]> = {},
) {
  return {
    key,
    result: beginEnrollment({
      enroll: { code, publicKey: key.base64 },
      pubKeyId: key.keyId,
      secure: true,
      clientKey: '10.0.0.1',
      keyStore: agentKeys,
      now: T0,
      ...overrides,
    }),
  };
}

function rejectionOf(result: ReturnType<typeof beginEnrollment>) {
  if ('rejection' in result) {
    return result.rejection;
  }
  throw new Error('expected a rejection');
}

function attemptOf(result: ReturnType<typeof beginEnrollment>) {
  if ('attempt' in result) {
    return result.attempt;
  }
  throw new Error('expected success');
}

function commit(
  attempt: ReturnType<typeof attemptOf>,
  key: { keyId: string },
  overrides: Partial<Parameters<typeof commitEnrollment>[0]> = {},
) {
  return commitEnrollment({
    attempt,
    pubKeyId: key.keyId,
    agentName: 'edge-1',
    keyStore: agentKeys,
    clientKey: 'c',
    ...overrides,
  });
}

function mint(label = 'edge-host-01', ttlHours?: number) {
  return enrollmentCodes.mintEnrollmentCode({ label, ttlHours, createdBy: 'user:admin', now: T0 });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Codes are minted at T0 with a fixed TTL, so the clock the code is checked against has to be
  // T0 too, or every test fails once the wall clock passes T0 + TTL.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  mockAllowEnrollment.mockReturnValue(false);
  mockAllowEdgeUrl.mockReturnValue(false);
  resetEnrollmentLimiterForTesting();
  db = createMigratedMemoryDatabase();
  agentKeys.createCollections(db);
  enrollmentCodes.createCollections(db);
});

afterEach(() => {
  stopEnrollmentExpirySweeper();
  vi.useRealTimers();
  db.close();
});

describe('parseEnrollBlock', () => {
  const key = newKey();
  const code = `dde_0123456789ab_${FORGED_TAIL}`;

  test('accepts the contract shape', () => {
    const parsed = parseEnrollBlock({ code, publicKey: key.base64 });
    expect(parsed).toMatchObject({ ok: true, code, publicKeyBase64: key.base64 });
    expect(parsed.ok && parsed.publicKey.equals(key.raw)).toBe(true);
  });

  test.each([
    ['null', null],
    ['an array', []],
    ['a string', 'dde'],
    ['a missing code', { publicKey: key.base64 }],
    ['a numeric code', { code: 123, publicKey: key.base64 }],
    ['a 19 character code', { code: 'a'.repeat(19), publicKey: key.base64 }],
    ['a 129 character code', { code: 'a'.repeat(129), publicKey: key.base64 }],
    ['a code with a bad character', { code: `${'a'.repeat(19)}!`, publicKey: key.base64 }],
    ['a code starting with a bad character', { code: `!${'a'.repeat(19)}`, publicKey: key.base64 }],
  ])('rejects %s as enroll-code-invalid', (_name, value) => {
    expect(parseEnrollBlock(value)).toMatchObject({
      ok: false,
      rejection: { code: 'enroll-code-invalid', closeCode: 1008 },
    });
  });

  test.each([
    ['a missing key', { code }],
    ['a short key', { code, publicKey: 'AAAA' }],
    ['a long key', { code, publicKey: `${key.base64}A` }],
    ['a 44 character non-base64 key', { code, publicKey: `${'!'.repeat(43)}=` }],
    ['non-canonical padding', { code, publicKey: `${key.base64.slice(0, 42)}B=` }],
    ['a 33 byte key', { code, publicKey: Buffer.alloc(33, 1).toString('base64') }],
  ])('rejects %s as enroll-key-invalid', (_name, value) => {
    expect(parseEnrollBlock(value)).toMatchObject({
      ok: false,
      rejection: { code: 'enroll-key-invalid' },
    });
  });

  test('accepts the shortest permitted code', () => {
    expect(parseEnrollBlock({ code: 'a'.repeat(20), publicKey: key.base64 }).ok).toBe(true);
  });

  test('accepts the longest permitted code', () => {
    expect(parseEnrollBlock({ code: 'a'.repeat(128), publicKey: key.base64 }).ok).toBe(true);
  });
});

describe('EnrollmentAttemptLimiter', () => {
  test('limits a client after the configured failures and frees it after the window', () => {
    const limiter = new EnrollmentAttemptLimiter(3, 1000);
    for (let index = 0; index < 3; index += 1) {
      expect(limiter.isClientLimited('a', index)).toBe(false);
      limiter.recordFailure('a', undefined, index);
    }
    expect(limiter.isClientLimited('a', 10)).toBe(true);
    expect(limiter.isClientLimited('b', 10)).toBe(false);
    expect(limiter.isClientLimited('a', 1500)).toBe(false);
  });

  test('limits a code id across different clients', () => {
    const limiter = new EnrollmentAttemptLimiter(2, 1000);
    limiter.recordFailure('a', 'code-1', 0);
    limiter.recordFailure('b', 'code-1', 1);
    expect(limiter.isCodeLimited('code-1', 2)).toBe(true);
    expect(limiter.isCodeLimited('code-2', 2)).toBe(false);
    expect(limiter.isCodeLimited(undefined, 2)).toBe(false);
    expect(limiter.isClientLimited('c', 2)).toBe(false);
  });

  test('drops the oldest tracked entry at capacity', () => {
    const limiter = new EnrollmentAttemptLimiter(1, 1000, 2);
    limiter.recordFailure('a', 'c1', 0);
    limiter.recordFailure('b', 'c2', 1);
    limiter.recordFailure('c', 'c3', 2);
    expect(limiter.isClientLimited('a', 3)).toBe(false);
    expect(limiter.isClientLimited('b', 3)).toBe(true);
    expect(limiter.isCodeLimited('c1', 3)).toBe(false);
    expect(limiter.isCodeLimited('c3', 3)).toBe(true);
  });

  test('a failure exactly one window old no longer counts', () => {
    const limiter = new EnrollmentAttemptLimiter(1, 1000);
    limiter.recordFailure('a', 'c1', 0);
    expect(limiter.isClientLimited('a', 999)).toBe(true);
    expect(limiter.isClientLimited('a', 1000)).toBe(false);
    expect(limiter.isCodeLimited('c1', 1000)).toBe(false);
  });

  test('looking up a client with no failures does not push a real one out', () => {
    const limiter = new EnrollmentAttemptLimiter(1, 1000, 2);
    limiter.recordFailure('a', undefined, 0);
    expect(limiter.isClientLimited('probe-1', 1)).toBe(false);
    expect(limiter.isClientLimited('probe-2', 1)).toBe(false);
    limiter.recordFailure('b', undefined, 2);
    expect(limiter.isClientLimited('a', 3)).toBe(true);
  });

  test('failures with no code id do not push a real code id out', () => {
    const limiter = new EnrollmentAttemptLimiter(1, 1000, 1);
    limiter.recordFailure('a', 'c1', 0);
    limiter.recordFailure('b', undefined, 1);
    expect(limiter.isCodeLimited('c1', 2)).toBe(true);
  });

  test('clear forgets everything', () => {
    const limiter = new EnrollmentAttemptLimiter(1, 1000);
    limiter.recordFailure('a', 'c1', 0);
    limiter.clear();
    expect(limiter.isClientLimited('a', 1)).toBe(false);
    expect(limiter.isCodeLimited('c1', 1)).toBe(false);
  });

  test('uses the real clock and the default limits', () => {
    const limiter = new EnrollmentAttemptLimiter();
    for (let index = 0; index < ENROLL_ATTEMPT_LIMIT; index += 1) {
      limiter.recordFailure('a', undefined);
    }
    expect(limiter.isClientLimited('a')).toBe(true);
    expect(ENROLL_ATTEMPT_WINDOW_MS).toBe(10 * 60 * 1000);
  });
});

describe('beginEnrollment', () => {
  test('accepts a usable code and returns an unregistered key record without spending it', () => {
    const minted = mint('prod-edge');
    const { key, result } = begin(minted.code);
    expect(result).toMatchObject({
      ok: true,
      attempt: { codeId: minted.record.codeId, keyRegistered: false, label: 'prod-edge' },
      keyRecord: { keyId: key.keyId, pubkey: key.base64, label: 'prod-edge', revokedAt: null },
    });
    expect(agentKeys.getKey(key.keyId)).toBeNull();
    expect(enrollmentCodes.listEnrollmentCodes(T0)[0].status).toBe('pending');
  });

  test('rejects a malformed block before touching the store', () => {
    const minted = mint();
    const { result } = begin(minted.code, newKey(), { enroll: 'nope' });
    expect(rejectionOf(result).code).toBe('enroll-code-invalid');
  });

  test('rejects an unknown code and a forged secret as enroll-code-invalid', () => {
    const minted = mint();
    const forged = `dde_${minted.record.codeId}_${FORGED_TAIL}`;
    expect(rejectionOf(begin(forged).result).code).toBe('enroll-code-invalid');
    expect(rejectionOf(begin(`dde_ffffffffffff_${FORGED_TAIL}`).result).code).toBe(
      'enroll-code-invalid',
    );
    expect(rejectionOf(begin('x'.repeat(30)).result).code).toBe('enroll-code-invalid');
    expect(enrollmentCodes.listEnrollmentCodes(T0)[0].status).toBe('pending');
  });

  test('rejects a pubKeyId that does not derive from the supplied key', () => {
    const minted = mint();
    const { result } = begin(minted.code, newKey(), { pubKeyId: '0123456789abcdef' });
    expect(rejectionOf(result).code).toBe('enroll-key-invalid');
  });

  test('maps expired, revoked and used codes to their own rejection', () => {
    const expired = mint('expired', 1);
    const revoked = mint('revoked');
    const used = mint('used');
    enrollmentCodes.revokeEnrollmentCode(revoked.record.codeId, 'user:admin', T0);
    const winner = begin(used.code);
    commit(attemptOf(winner.result), winner.key);
    const later = new Date(T0.getTime() + 2 * HOUR);

    expect(rejectionOf(begin(expired.code, newKey(), { now: later }).result).code).toBe(
      'enroll-code-expired',
    );
    expect(rejectionOf(begin(revoked.code).result).code).toBe('enroll-code-revoked');
    expect(rejectionOf(begin(used.code).result).code).toBe('enroll-code-used');
  });

  test.each(['expired', 'revoked', 'used'])(
    'logs the code id, never the code, for an %s code',
    (state) => {
      const minted = mint(state, 1);
      let now = T0;
      if (state === 'expired') {
        now = new Date(T0.getTime() + 2 * HOUR);
      } else if (state === 'revoked') {
        enrollmentCodes.revokeEnrollmentCode(minted.record.codeId, 'user:admin', T0);
      } else {
        const winner = begin(minted.code);
        commit(attemptOf(winner.result), winner.key);
      }

      // The store logs the same code id on revoke, which is not the line under test.
      mockLog.info.mockClear();

      begin(minted.code, newKey(), { now });

      expect(mockLog.info).toHaveBeenCalledWith(
        { codeId: minted.record.codeId },
        expect.any(String),
      );
      const logged = JSON.stringify(mockLog.info.mock.calls);
      expect(logged).not.toContain(minted.code);
      expect(logged).not.toContain(minted.code.slice(17));
    },
  );

  test('treats a spent code presented by the same key as a retry of a lost welcome', () => {
    const minted = mint('prod-edge');
    const first = begin(minted.code);
    expect(commit(attemptOf(first.result), first.key)).toBeUndefined();
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);

    const retry = begin(minted.code, first.key);
    expect(retry.result).toMatchObject({
      ok: true,
      attempt: { keyRegistered: true, label: 'prod-edge' },
      keyRecord: { keyId: first.key.keyId },
    });
    expect(commit(attemptOf(retry.result), first.key)).toBeUndefined();
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(agentKeys.listKeys()).toHaveLength(1);
  });

  test('a retry from a key that was revoked after enrolling gets unknown-key', () => {
    const minted = mint();
    const first = begin(minted.code);
    commit(attemptOf(first.result), first.key);
    agentKeys.revokeKey(first.key.keyId);
    expect(rejectionOf(begin(minted.code, first.key).result).code).toBe('unknown-key');
  });

  test('a key that is already active is a normal hello and the fresh code is not spent', () => {
    const minted = mint('second-code');
    const key = newKey();
    agentKeys.addKey(key.raw, 'manual');
    const { result } = begin(minted.code, key);
    expect(result).toMatchObject({
      ok: true,
      attempt: { keyRegistered: true, codeId: minted.record.codeId },
      keyRecord: { keyId: key.keyId, label: 'manual' },
    });
    expect(commit(attemptOf(result), key)).toBeUndefined();
    expect(enrollmentCodes.listEnrollmentCodes(T0)[0].status).toBe('pending');
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('an active key whose stored public key differs from the supplied one is enroll-key-invalid', () => {
    const minted = mint();
    const key = newKey();
    const otherKey = newKey();
    const keyStore = {
      ...agentKeys,
      getKey: () => ({
        keyId: key.keyId,
        pubkey: otherKey.base64,
        label: 'x',
        createdAt: T0.toISOString(),
        revokedAt: null,
      }),
    } as unknown as typeof agentKeys;
    const { result } = begin(minted.code, key, { keyStore });
    expect(rejectionOf(result).code).toBe('enroll-key-invalid');
    expect(enrollmentCodes.listEnrollmentCodes(T0)[0].status).toBe('pending');
  });

  describe('transport policy', () => {
    test('refuses plaintext by default with enroll-disabled', () => {
      const minted = mint();
      const rejection = rejectionOf(begin(minted.code, newKey(), { secure: false }).result);
      expect(rejection.code).toBe('enroll-disabled');
      expect(rejection.message).toContain('DD_PORTWING_ALLOW_INSECURE_ENROLLMENT');
      expect(rejection.message).toContain('DD_PORTWING_ALLOW_INSECURE_EDGE_URL');
      expect(enrollmentCodes.listEnrollmentCodes(T0)[0].status).toBe('pending');
    });

    test.each([
      [true, false],
      [false, true],
    ])('refuses plaintext when only one opt-in is set (%s, %s)', (enrollment, edgeUrl) => {
      mockAllowEnrollment.mockReturnValue(enrollment);
      mockAllowEdgeUrl.mockReturnValue(edgeUrl);
      const minted = mint();
      expect(rejectionOf(begin(minted.code, newKey(), { secure: false }).result).code).toBe(
        'enroll-disabled',
      );
    });

    test('accepts plaintext only when both opt-ins are set, and warns', () => {
      mockAllowEnrollment.mockReturnValue(true);
      mockAllowEdgeUrl.mockReturnValue(true);
      const minted = mint();
      expect(begin(minted.code, newKey(), { secure: false }).result).toMatchObject({ ok: true });
      expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('plaintext'));
    });

    test('over TLS the opt-ins are not consulted and nothing warns', () => {
      const minted = mint();
      expect(begin(minted.code).result).toMatchObject({ ok: true });
      expect(mockLog.warn).not.toHaveBeenCalled();
    });
  });

  describe('rate limiting', () => {
    test('limits a client after repeated failures, even for a valid code', () => {
      const minted = mint();
      for (let index = 0; index < ENROLL_ATTEMPT_LIMIT; index += 1) {
        expect(rejectionOf(begin(`dde_ffffffffffff_${FORGED_TAIL}`).result).code).toBe(
          'enroll-code-invalid',
        );
      }
      expect(rejectionOf(begin(minted.code).result).code).toBe('enroll-rate-limited');
      expect(begin(minted.code, newKey(), { clientKey: '10.0.0.2' }).result).toMatchObject({
        ok: true,
      });
    });

    test('a pubKeyId mismatch costs nothing, so it cannot lock out a real enrollment', () => {
      const minted = mint();
      for (let index = 0; index < ENROLL_ATTEMPT_LIMIT + 2; index += 1) {
        expect(
          rejectionOf(
            begin(`dde_ffffffffffff_${FORGED_TAIL}`, newKey(), { pubKeyId: '0123456789abcdef' })
              .result,
          ).code,
        ).toBe('enroll-key-invalid');
      }
      expect(begin(minted.code).result).toMatchObject({ ok: true });
    });

    test('wrong secrets for a code id lock out more wrong secrets, never the real holder', () => {
      const minted = mint();
      const forged = `dde_${minted.record.codeId}_${FORGED_TAIL}`;
      for (let index = 0; index < ENROLL_ATTEMPT_LIMIT; index += 1) {
        expect(
          rejectionOf(begin(forged, newKey(), { clientKey: `10.0.1.${index}` }).result).code,
        ).toBe('enroll-code-invalid');
      }
      expect(rejectionOf(begin(forged, newKey(), { clientKey: '10.0.9.8' }).result).code).toBe(
        'enroll-rate-limited',
      );
      expect(begin(minted.code, newKey(), { clientKey: '10.0.9.9' }).result).toMatchObject({
        ok: true,
      });
    });

    test('a state rejection from a caller that knows the secret does not count', () => {
      const revoked = mint('revoked');
      enrollmentCodes.revokeEnrollmentCode(revoked.record.codeId, 'user:admin', T0);
      const minted = mint();
      for (let index = 0; index < ENROLL_ATTEMPT_LIMIT + 2; index += 1) {
        expect(rejectionOf(begin(revoked.code).result).code).toBe('enroll-code-revoked');
      }
      expect(begin(minted.code).result).toMatchObject({ ok: true });
    });

    test('does not count a successful attempt', () => {
      for (let index = 0; index < ENROLL_ATTEMPT_LIMIT + 2; index += 1) {
        const minted = mint(`h-${index}`);
        expect(begin(minted.code).result).toMatchObject({ ok: true });
      }
    });
  });

  test('audits codes that lapsed since the last sweep before it looks the code up', () => {
    const lapsed = mint('lapsed', 1);
    const live = mint('live');
    const later = new Date(T0.getTime() + 2 * HOUR);
    expect(begin(live.code, newKey(), { now: later }).result).toMatchObject({ ok: true });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'agent-enroll-code-expired',
        details: expect.stringContaining(lapsed.record.codeId),
      }),
    );
  });

  test('defaults the clock to now', () => {
    const minted = enrollmentCodes.mintEnrollmentCode({ label: 'now', createdBy: 'user:admin' });
    const key = newKey();
    expect(
      beginEnrollment({
        enroll: { code: minted.code, publicKey: key.base64 },
        pubKeyId: key.keyId,
        secure: true,
        clientKey: 'c',
        keyStore: agentKeys,
      }),
    ).toMatchObject({ ok: true });
  });
});

describe('commitEnrollment', () => {
  function prepared(code: string) {
    const { key, result } = begin(code);
    return { key, attempt: attemptOf(result) };
  }

  test('registers the key under the code label, spends the code and audits it', () => {
    const minted = mint('prod-edge');
    const { key, attempt } = prepared(minted.code);
    expect(commit(attempt, key, { agentName: 'prod-edge-1' })).toBeUndefined();

    expect(agentKeys.getKey(key.keyId)).toMatchObject({ pubkey: key.base64, label: 'prod-edge' });
    expect(enrollmentCodes.listEnrollmentCodes(T0)[0]).toMatchObject({
      status: 'consumed',
      consumedKeyId: key.keyId,
      consumedAgentName: 'prod-edge-1',
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'agent-enroll-code-consumed',
      status: 'success',
      containerName: 'agent-enrollment',
      details: `Enrollment code ${minted.record.codeId} used; agent=prod-edge-1; keyId=${key.keyId}`,
    });
    expect(JSON.stringify(mockRecordAuditEvent.mock.calls)).not.toContain(minted.code.slice(17));
  });

  test('exactly one of two concurrent hellos gets the code', () => {
    const minted = mint();
    const a = prepared(minted.code);
    const b = prepared(minted.code);
    const outcomes = [commit(a.attempt, a.key), commit(b.attempt, b.key)];
    expect(outcomes.filter((outcome) => outcome === undefined)).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome !== undefined)?.code).toBe('enroll-code-used');
    expect(agentKeys.listKeys()).toHaveLength(1);
  });

  test('reports a code that was revoked after the lookup', () => {
    const minted = mint();
    const { key, attempt } = prepared(minted.code);
    enrollmentCodes.revokeEnrollmentCode(minted.record.codeId, 'user:a', T0);
    expect(commit(attempt, key)).toMatchObject({
      code: 'enroll-code-revoked',
      message: 'Enrollment code is revoked',
      closeCode: 1008,
    });
    expect(agentKeys.getKey(key.keyId)).toBeNull();
  });

  test('reports a code that expired after the lookup', () => {
    const minted = mint('short', 1);
    const { key, attempt } = prepared(minted.code);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0.getTime() + 2 * HOUR));
    expect(commit(attempt, key)).toMatchObject({ code: 'enroll-code-expired' });
  });

  test('reports a code that disappeared after the lookup as invalid', () => {
    const minted = mint();
    const { key, attempt } = prepared(minted.code);
    db.prepare('DELETE FROM agent_enrollment_codes').run();
    expect(commit(attempt, key)).toMatchObject({
      code: 'enroll-code-invalid',
      message: 'Invalid enrollment code',
    });
  });

  test('a key that is already registered is enroll-key-invalid and the code is not burned', () => {
    const minted = mint();
    const { key, attempt } = prepared(minted.code);
    agentKeys.addKey(key.raw, 'manual');
    expect(commit(attempt, key)).toMatchObject({ code: 'enroll-key-invalid' });
    expect(enrollmentCodes.listEnrollmentCodes(T0)[0].status).toBe('pending');
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('an unexpected store failure closes with 1011, does not burn the code and logs no code', () => {
    const minted = mint();
    const { key, attempt } = prepared(minted.code);
    const failing = {
      ...agentKeys,
      addKey: () => {
        throw new Error('disk full');
      },
    } as unknown as typeof agentKeys;
    expect(commit(attempt, key, { keyStore: failing })).toEqual({
      code: 'internal-error',
      message: 'could not complete enrollment',
      closeCode: 1011,
    });
    expect(enrollmentCodes.listEnrollmentCodes(T0)[0].status).toBe('pending');
    expect(mockLog.error).toHaveBeenCalledWith(
      { codeId: minted.record.codeId },
      expect.stringContaining('disk full'),
    );
    expect(JSON.stringify(mockLog.error.mock.calls)).not.toContain(minted.code.slice(17));
  });
});

describe('audit helpers', () => {
  const record = {
    codeId: '0123456789ab',
    label: 'edge-host-01',
    createdAt: T0.toISOString(),
    createdBy: 'user:admin',
    expiresAt: new Date(T0.getTime() + 24 * HOUR).toISOString(),
    status: 'pending' as const,
  };

  test('records mint and revoke without any secret', () => {
    recordEnrollmentCodeCreatedAuditEvent(record, 'user:admin');
    recordEnrollmentCodeRevokedAuditEvent(record, 'user:other');
    expect(mockRecordAuditEvent).toHaveBeenNthCalledWith(1, {
      action: 'agent-enroll-code-created',
      status: 'success',
      containerName: 'agent-enrollment',
      details: `Minted enrollment code 0123456789ab; label=edge-host-01; by=user:admin; expires=${record.expiresAt}`,
    });
    expect(mockRecordAuditEvent).toHaveBeenNthCalledWith(2, {
      action: 'agent-enroll-code-revoked',
      status: 'success',
      containerName: 'agent-enrollment',
      details: 'Revoked enrollment code 0123456789ab; label=edge-host-01; by=user:other',
    });
  });

  test('records a consume', () => {
    recordEnrollmentCodeConsumedAuditEvent('0123456789ab', 'edge-1', 'kid');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'agent-enroll-code-consumed' }),
    );
  });

  test('audits each lapsed code once with an info status', () => {
    mint('lapsed', 1);
    const later = new Date(T0.getTime() + 2 * HOUR);
    expect(auditExpiredEnrollmentCodes(later)).toBe(1);
    expect(auditExpiredEnrollmentCodes(later)).toBe(0);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'agent-enroll-code-expired', status: 'info' }),
    );
  });

  test('defaults the clock to now', () => {
    expect(auditExpiredEnrollmentCodes()).toBe(0);
  });
});

describe('expiry sweeper', () => {
  test('audits lapsed codes on a timer, only starts once and survives a failure', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    mint('lapsed', 1);
    startEnrollmentExpirySweeper();
    startEnrollmentExpirySweeper();

    vi.advanceTimersByTime(ENROLL_EXPIRY_SWEEP_INTERVAL_MS);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();

    vi.advanceTimersByTime(HOUR);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);

    mockRecordAuditEvent.mockImplementationOnce(() => {
      throw new Error('audit store down');
    });
    mint('lapsed-again', 1);
    vi.advanceTimersByTime(2 * HOUR);
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('audit store down'));
  });

  test('starting twice leaves one timer, and it can be stopped and started again', () => {
    vi.useFakeTimers();
    startEnrollmentExpirySweeper();
    startEnrollmentExpirySweeper();
    expect(vi.getTimerCount()).toBe(1);
    stopEnrollmentExpirySweeper();
    expect(vi.getTimerCount()).toBe(0);
    startEnrollmentExpirySweeper();
    expect(vi.getTimerCount()).toBe(1);
  });

  test('stopping clears the timer and is safe to repeat', () => {
    vi.useFakeTimers();
    startEnrollmentExpirySweeper();
    stopEnrollmentExpirySweeper();
    stopEnrollmentExpirySweeper();
    expect(vi.getTimerCount()).toBe(0);
  });
});
