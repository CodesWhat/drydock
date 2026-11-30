/**
 * Tests for the Portwing enrollment code store.
 */
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as codes from './agent-enrollment-codes.js';
import type { Database } from './db/driver.js';

const { mockLogInfo } = vi.hoisted(() => ({ mockLogInfo: vi.fn() }));

vi.mock('../log/index.js', () => ({
  default: { child: vi.fn(() => ({ info: mockLogInfo, warn: vi.fn(), debug: vi.fn() })) },
}));

const T0 = new Date('2026-11-29T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let db: Database;

function mint(overrides: Partial<codes.MintEnrollmentCodeInput> = {}) {
  return codes.mintEnrollmentCode({
    label: 'edge-host-01',
    createdBy: 'user:admin',
    now: T0,
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  codes.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('before the store is wired', () => {
  test('reads are empty and writes refuse', async () => {
    vi.resetModules();
    const unwired = await import('./agent-enrollment-codes.js');
    expect(unwired.listEnrollmentCodes()).toEqual([]);
    expect(unwired.lookupEnrollmentCode('dde_aaaaaaaaaaaa_AAAAAAAAAAAAAAAAAAAAAA')).toEqual({
      kind: 'invalid',
    });
    expect(unwired.takeNewlyExpiredEnrollmentCodes()).toEqual([]);
    expect(unwired.pruneEnrollmentCodes()).toBe(0);
    expect(() => unwired.mintEnrollmentCode({ label: 'x', createdBy: 'user:a' })).toThrow(
      'not initialized',
    );
    expect(() => unwired.revokeEnrollmentCode('a', 'user:a')).toThrow('not initialized');
    expect(() =>
      unwired.consumeEnrollmentCode({
        codeId: 'a',
        keyId: 'k',
        agentName: 'n',
        register: () => undefined,
      }),
    ).toThrow('not initialized');
  });
});

describe('mintEnrollmentCode', () => {
  test('returns a 128-bit code that matches the agent contract and is shown once', () => {
    const minted = mint();
    expect(minted.code).toMatch(codes.ENROLLMENT_CODE_PATTERN);
    expect(minted.code).toMatch(/^[A-Za-z0-9_-]{20,128}$/);
    const secret = minted.code.slice(17);
    expect(Buffer.from(secret, 'base64url')).toHaveLength(16);
    expect(minted.code).toContain(minted.record.codeId);
    expect(minted.record).toMatchObject({
      label: 'edge-host-01',
      createdBy: 'user:admin',
      createdAt: T0.toISOString(),
      status: 'pending',
    });
  });

  test('defaults to 24 hours and honours a shorter or the 7 day maximum lifetime', () => {
    expect(Date.parse(mint().record.expiresAt) - T0.getTime()).toBe(DAY);
    expect(Date.parse(mint({ ttlHours: 0.5 }).record.expiresAt) - T0.getTime()).toBe(HOUR / 2);
    expect(Date.parse(mint({ ttlHours: 168 }).record.expiresAt) - T0.getTime()).toBe(7 * DAY);
  });

  test.each([0, -1, 168.01, Number.NaN, Number.POSITIVE_INFINITY, '24' as unknown as number])(
    'rejects a lifetime of %s',
    (ttlHours) => {
      expect(() => mint({ ttlHours })).toThrow(codes.EnrollmentCodeValidationError);
    },
  );

  test.each([
    ['', 'non-empty'],
    ['   ', 'non-empty'],
    [undefined, 'non-empty'],
    ['x'.repeat(65), 'at most 64'],
    ['bad\nlabel', 'control characters'],
  ])('rejects the label %j', (label, message) => {
    expect(() => mint({ label: label as string })).toThrow(message);
  });

  test('retries when a generated code id is already taken', async () => {
    const crypto = await import('node:crypto');
    const first = mint();
    const taken = Buffer.from(first.record.codeId, 'hex');
    const real = crypto.default.randomBytes.bind(crypto.default);
    let idCalls = 0;
    const spy = vi.spyOn(crypto.default, 'randomBytes').mockImplementation(((size: number) => {
      if (size === codes.ENROLLMENT_CODE_ID_BYTES) {
        idCalls += 1;
        return idCalls === 1 ? taken : real(size);
      }
      return real(size);
    }) as typeof crypto.default.randomBytes);
    const second = mint({ label: 'second' });
    spy.mockRestore();
    expect(idCalls).toBe(2);
    expect(second.record.codeId).not.toBe(first.record.codeId);
  });

  test('trims the label', () => {
    expect(mint({ label: '  padded  ' }).record.label).toBe('padded');
  });

  test('stores only a digest of the secret, never the code', () => {
    const minted = mint();
    const rows = JSON.stringify(db.prepare('SELECT * FROM agent_enrollment_codes').all());
    const secret = minted.code.slice(17);
    expect(rows).not.toContain(secret);
    expect(rows).not.toContain(minted.code);
    expect(db.prepare('SELECT code_hash FROM agent_enrollment_codes').get()?.code_hash).toMatch(
      /^[A-Za-z0-9+/]{43}=$/,
    );
  });

  test('does not log the code', () => {
    const minted = mint();
    expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain(minted.code.slice(17));
    expect(mockLogInfo).toHaveBeenCalledWith(
      expect.objectContaining({ codeId: minted.record.codeId }),
      expect.any(String),
    );
  });

  test('caps the number of pending codes but not spent ones', () => {
    for (let index = 0; index < codes.ENROLLMENT_CODE_MAX_PENDING; index += 1) {
      mint({ label: `host-${index}` });
    }
    expect(() => mint()).toThrow(codes.EnrollmentCodeLimitError);

    const first = codes.listEnrollmentCodes(T0).at(-1) as codes.EnrollmentCodeRecord;
    codes.revokeEnrollmentCode(first.codeId, 'user:admin', T0);
    expect(() => mint()).not.toThrow();
  });

  test('prunes rows that ended before the retention window', () => {
    const old = mint();
    codes.revokeEnrollmentCode(old.record.codeId, 'user:admin', T0);
    const later = new Date(T0.getTime() + (codes.ENROLLMENT_CODE_RETENTION_DAYS + 1) * DAY);
    mint({ now: later });
    expect(codes.listEnrollmentCodes(later).map((record) => record.codeId)).not.toContain(
      old.record.codeId,
    );
  });
});

describe('lookupEnrollmentCode', () => {
  test('accepts a pending code and reports its label', () => {
    const minted = mint();
    expect(codes.lookupEnrollmentCode(minted.code, T0)).toEqual({
      kind: 'usable',
      codeId: minted.record.codeId,
      label: 'edge-host-01',
    });
  });

  test('does not spend the code', () => {
    const minted = mint();
    codes.lookupEnrollmentCode(minted.code, T0);
    codes.lookupEnrollmentCode(minted.code, T0);
    expect(codes.listEnrollmentCodes(T0)[0].status).toBe('pending');
  });

  test.each([
    ['empty', ''],
    ['wrong prefix', 'ddk_aaaaaaaaaaaa_AAAAAAAAAAAAAAAAAAAAAA'],
    ['too short', 'dde_aaaaaaaaaaaa_short'],
    ['bad charset', 'dde_aaaaaaaaaaaa_AAAAAAAAAAAAAAAAAAAA!!'],
    ['unknown id', 'dde_aaaaaaaaaaaa_AAAAAAAAAAAAAAAAAAAAAA'],
  ])('treats a %s code as invalid', (_name, code) => {
    mint();
    expect(codes.lookupEnrollmentCode(code, T0)).toEqual({ kind: 'invalid' });
  });

  test('treats a known id with the wrong secret as invalid, same as an unknown id', () => {
    const minted = mint();
    const forged = `dde_${minted.record.codeId}_AAAAAAAAAAAAAAAAAAAAAA`;
    expect(codes.lookupEnrollmentCode(forged, T0)).toEqual({ kind: 'invalid' });
  });

  test('compares the digest in constant time', async () => {
    const crypto = await import('node:crypto');
    const spy = vi.spyOn(crypto.default, 'timingSafeEqual');
    const minted = mint();
    codes.lookupEnrollmentCode(minted.code, T0);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  test('refuses a row whose stored digest has the wrong length without comparing', () => {
    const minted = mint();
    db.prepare('UPDATE agent_enrollment_codes SET code_hash = ?').run('short');
    expect(codes.lookupEnrollmentCode(minted.code, T0)).toEqual({ kind: 'invalid' });
  });

  test('reports expired, revoked and consumed states', () => {
    const expired = mint({ ttlHours: 1 });
    const revoked = mint({ label: 'revoked' });
    const spent = mint({ label: 'spent' });
    codes.revokeEnrollmentCode(revoked.record.codeId, 'user:admin', T0);
    codes.consumeEnrollmentCode({
      codeId: spent.record.codeId,
      keyId: '0123456789abcdef',
      agentName: 'edge-host-01',
      register: () => undefined,
      now: T0,
    });
    const later = new Date(T0.getTime() + 2 * HOUR);

    expect(codes.lookupEnrollmentCode(expired.code, later)).toEqual({
      kind: 'expired',
      codeId: expired.record.codeId,
    });
    expect(codes.lookupEnrollmentCode(revoked.code, T0)).toEqual({
      kind: 'revoked',
      codeId: revoked.record.codeId,
    });
    expect(codes.lookupEnrollmentCode(spent.code, T0)).toEqual({
      kind: 'consumed',
      codeId: spent.record.codeId,
      consumedKeyId: '0123456789abcdef',
    });
  });

  test('treats a code as expired at the instant it lapses', () => {
    const minted = mint({ ttlHours: 1 });
    expect(
      codes.lookupEnrollmentCode(minted.code, new Date(Date.parse(minted.record.expiresAt) - 1)),
    ).toMatchObject({ kind: 'usable' });
    expect(
      codes.lookupEnrollmentCode(minted.code, new Date(minted.record.expiresAt)),
    ).toMatchObject({ kind: 'expired' });
  });
});

describe('consumeEnrollmentCode', () => {
  const input = (codeId: string, register = vi.fn()) => ({
    codeId,
    keyId: '0123456789abcdef',
    agentName: 'edge-host-01',
    register,
    now: T0,
  });

  test('spends the code, runs register and records who used it', () => {
    const minted = mint();
    const register = vi.fn();
    expect(codes.consumeEnrollmentCode(input(minted.record.codeId, register))).toEqual({
      ok: true,
    });
    expect(register).toHaveBeenCalledTimes(1);
    expect(codes.listEnrollmentCodes(T0)[0]).toMatchObject({
      status: 'consumed',
      consumedAt: T0.toISOString(),
      consumedKeyId: '0123456789abcdef',
      consumedAgentName: 'edge-host-01',
    });
  });

  test('is single use: the second caller loses and register does not run', () => {
    const minted = mint();
    codes.consumeEnrollmentCode(input(minted.record.codeId));
    const register = vi.fn();
    expect(codes.consumeEnrollmentCode(input(minted.record.codeId, register))).toEqual({
      ok: false,
      reason: 'used',
    });
    expect(register).not.toHaveBeenCalled();
  });

  test('rolls the spend back when register throws, so the code is not burned', () => {
    const minted = mint();
    expect(() =>
      codes.consumeEnrollmentCode(
        input(minted.record.codeId, () => {
          throw new Error('key conflict');
        }),
      ),
    ).toThrow('key conflict');
    expect(codes.lookupEnrollmentCode(minted.code, T0)).toMatchObject({ kind: 'usable' });
  });

  test('refuses expired, revoked and unknown codes', () => {
    const expired = mint({ ttlHours: 1 });
    const revoked = mint({ label: 'revoked' });
    codes.revokeEnrollmentCode(revoked.record.codeId, 'user:admin', T0);
    const later = new Date(T0.getTime() + 2 * HOUR);

    expect(codes.consumeEnrollmentCode({ ...input(expired.record.codeId), now: later })).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(codes.consumeEnrollmentCode(input(revoked.record.codeId))).toEqual({
      ok: false,
      reason: 'revoked',
    });
    expect(codes.consumeEnrollmentCode(input('ffffffffffff'))).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  test('defaults the clock to now', () => {
    const minted = codes.mintEnrollmentCode({ label: 'live', createdBy: 'user:admin' });
    expect(
      codes.consumeEnrollmentCode({
        codeId: minted.record.codeId,
        keyId: '0123456789abcdef',
        agentName: 'live',
        register: () => undefined,
      }),
    ).toEqual({ ok: true });
  });
});

describe('revokeEnrollmentCode', () => {
  test('revokes an unspent code once', () => {
    const minted = mint();
    const result = codes.revokeEnrollmentCode(minted.record.codeId, 'user:admin', T0);
    expect(result).toMatchObject({
      status: 'revoked',
      record: { status: 'revoked', revokedBy: 'user:admin', revokedAt: T0.toISOString() },
    });
    expect(codes.revokeEnrollmentCode(minted.record.codeId, 'user:admin', T0)).toEqual({
      status: 'not-revocable',
    });
  });

  test('cannot revoke a spent code and reports an unknown one', () => {
    const minted = mint();
    codes.consumeEnrollmentCode({
      codeId: minted.record.codeId,
      keyId: '0123456789abcdef',
      agentName: 'a',
      register: () => undefined,
      now: T0,
    });
    expect(codes.revokeEnrollmentCode(minted.record.codeId, 'user:admin', T0)).toEqual({
      status: 'not-revocable',
    });
    expect(codes.revokeEnrollmentCode('ffffffffffff', 'user:admin', T0)).toEqual({
      status: 'not-found',
    });
  });
});

describe('listEnrollmentCodes', () => {
  test('lists newest first with a derived status and no secrets', () => {
    const older = mint({ label: 'older', now: T0 });
    const newer = mint({ label: 'newer', now: new Date(T0.getTime() + HOUR) });
    const listed = codes.listEnrollmentCodes(new Date(T0.getTime() + HOUR));
    expect(listed.map((record) => record.codeId)).toEqual([
      newer.record.codeId,
      older.record.codeId,
    ]);
    expect(JSON.stringify(listed)).not.toContain(older.code.slice(17));
    expect(JSON.stringify(listed)).not.toContain('code_hash');
  });

  test('marks a lapsed code expired', () => {
    mint({ ttlHours: 1 });
    expect(codes.listEnrollmentCodes(new Date(T0.getTime() + 2 * HOUR))[0].status).toBe('expired');
  });
});

describe('takeNewlyExpiredEnrollmentCodes', () => {
  test('returns each lapsed unspent code exactly once', () => {
    const lapsed = mint({ ttlHours: 1, label: 'lapsed' });
    mint({ label: 'still-good' });
    const spent = mint({ ttlHours: 1, label: 'spent' });
    codes.consumeEnrollmentCode({
      codeId: spent.record.codeId,
      keyId: '0123456789abcdef',
      agentName: 'a',
      register: () => undefined,
      now: T0,
    });
    const later = new Date(T0.getTime() + 2 * HOUR);

    expect(codes.takeNewlyExpiredEnrollmentCodes(T0)).toEqual([]);
    expect(codes.takeNewlyExpiredEnrollmentCodes(later).map((record) => record.codeId)).toEqual([
      lapsed.record.codeId,
    ]);
    expect(codes.takeNewlyExpiredEnrollmentCodes(later)).toEqual([]);
  });

  test('defaults the clock to now', () => {
    expect(codes.takeNewlyExpiredEnrollmentCodes()).toEqual([]);
  });
});

describe('pruneEnrollmentCodes', () => {
  test('keeps recent rows, drops old ones and keeps a row it cannot date', () => {
    const recent = mint({ label: 'recent' });
    const old = mint({ label: 'old' });
    const undated = mint({ label: 'undated' });
    codes.revokeEnrollmentCode(old.record.codeId, 'user:admin', new Date(T0.getTime() - 100 * DAY));
    codes.revokeEnrollmentCode(recent.record.codeId, 'user:admin', T0);
    db.prepare('UPDATE agent_enrollment_codes SET revoked_at = ? WHERE code_id = ?').run(
      'not-a-date',
      undated.record.codeId,
    );

    expect(codes.pruneEnrollmentCodes({ now: T0 })).toBe(1);
    expect(
      codes
        .listEnrollmentCodes(T0)
        .map((record) => record.label)
        .sort(),
    ).toEqual(['recent', 'undated']);
  });

  test('uses the real clock and the default retention', () => {
    expect(codes.pruneEnrollmentCodes()).toBe(0);
  });
});
