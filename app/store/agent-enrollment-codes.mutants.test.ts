/**
 * Mutation-killing tests for the Portwing enrollment code store: code shape,
 * lifetime arithmetic, label validation, error identity, log events and the
 * retention boundary.
 */
import nodeCrypto from 'node:crypto';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as codes from './agent-enrollment-codes.js';
import type { Database } from './db/driver.js';

const { mockLogInfo, mockChild } = vi.hoisted(() => {
  const mockLogInfo = vi.fn();
  return {
    mockLogInfo,
    mockChild: vi.fn(() => ({ info: mockLogInfo, warn: vi.fn(), debug: vi.fn() })),
  };
});

vi.mock('../log/index.js', () => ({ default: { child: mockChild } }));

const loggerChildCalls = [...mockChild.mock.calls];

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
  mockLogInfo.mockClear();
  db = createMigratedMemoryDatabase();
  codes.createCollections(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('module wiring', () => {
  test('logs under the store.agent-enrollment-codes component', () => {
    expect(loggerChildCalls).toContainEqual([{ component: 'store.agent-enrollment-codes' }]);
  });
});

describe('code shape', () => {
  const id = 'abcdef012345';
  const secret = 'A'.repeat(22);

  test('a minted code starts with dde_, then the id, then the secret', () => {
    const { code, record } = mint();
    expect(code.startsWith('dde_')).toBe(true);
    expect(code.startsWith(`dde_${record.codeId}_`)).toBe(true);
    expect(code.split('_')[1]).toBe(record.codeId);
    expect(code.length).toBe(4 + 12 + 1 + 22);
  });

  test('the pattern accepts exactly the documented shape', () => {
    expect(codes.ENROLLMENT_CODE_PATTERN.test(`dde_${id}_${secret}`)).toBe(true);
    expect(codes.ENROLLMENT_CODE_PATTERN.test(`dde_${id}_${'a-_Z09'.repeat(3)}abcd`)).toBe(true);
  });

  test.each([
    ['leading garbage', `x dde_${id}_${secret}`],
    ['trailing garbage', `dde_${id}_${secret}x`],
    ['trailing newline', `dde_${id}_${secret}\n`],
    ['11 hex id chars', `dde_${id.slice(1)}_${secret}`],
    ['13 hex id chars', `dde_${id}0_${secret}`],
    ['uppercase id', `dde_${id.toUpperCase()}_${secret}`],
    ['non-hex id', `dde_${'g'.repeat(12)}_${secret}`],
    ['21 secret chars', `dde_${id}_${secret.slice(1)}`],
    ['23 secret chars', `dde_${id}_${secret}A`],
    ['secret with a plus', `dde_${id}_${'+'.repeat(22)}`],
    ['secret with a slash', `dde_${id}_${'/'.repeat(22)}`],
    ['secret with a space', `dde_${id}_${' '.repeat(22)}`],
    ['missing prefix', `${id}_${secret}`],
  ])('the pattern rejects %s', (_name, value) => {
    expect(codes.ENROLLMENT_CODE_PATTERN.test(value)).toBe(false);
  });

  test.each([
    ['leading garbage', (c: string) => `x${c}`],
    ['trailing garbage', (c: string) => `${c}x`],
    ['one char short', (c: string) => c.slice(0, -1)],
    ['one char long', (c: string) => `${c}A`],
  ])('lookup treats a minted code with %s as invalid', (_name, mutate) => {
    const { code } = mint();
    expect(codes.lookupEnrollmentCode(code, T0).kind).toBe('usable');
    expect(codes.lookupEnrollmentCode(mutate(code), T0)).toEqual({ kind: 'invalid' });
  });
});

describe('lifetime arithmetic', () => {
  test('one hour is exactly 3 600 000 ms', () => {
    expect(mint({ ttlHours: 1 }).record.expiresAt).toBe(
      new Date(T0.getTime() + HOUR).toISOString(),
    );
  });

  test('the default lifetime is 24 hours', () => {
    expect(mint().record.expiresAt).toBe(new Date(T0.getTime() + DAY).toISOString());
  });

  test('a fractional hour keeps its fraction', () => {
    expect(mint({ ttlHours: 0.5 }).record.expiresAt).toBe(
      new Date(T0.getTime() + HOUR / 2).toISOString(),
    );
  });

  test('the cap is 7 days: 100h and 168h are fine, 168.5h is not', () => {
    expect(mint({ ttlHours: 100 }).record.expiresAt).toBe(
      new Date(T0.getTime() + 100 * HOUR).toISOString(),
    );
    expect(mint({ ttlHours: 168 }).record.expiresAt).toBe(
      new Date(T0.getTime() + 168 * HOUR).toISOString(),
    );
    expect(() => mint({ ttlHours: 168.5 })).toThrow(
      'expiresInHours must be more than 0 and at most 168 (7 days)',
    );
  });
});

describe('label validation', () => {
  test('a 64 character label is accepted, 65 is refused', () => {
    expect(mint({ label: 'a'.repeat(64) }).record.label).toBe('a'.repeat(64));
    expect(() => mint({ label: 'a'.repeat(65) })).toThrow('label must be at most 64 characters');
  });

  test('length is measured after trimming', () => {
    expect(mint({ label: `  ${'a'.repeat(64)}  ` }).record.label).toBe('a'.repeat(64));
  });

  test.each(['\u0000', '\u0001', '\u001f', '\u007f'])(
    'refuses control character %j inside the label',
    (ch) => {
      expect(() => mint({ label: `a${ch}b` })).toThrow('label must not contain control characters');
    },
  );

  test.each([' ', ' ', '\u0080', 'é', '中'])(
    'allows printable character %j inside the label',
    (ch) => {
      expect(mint({ label: `a${ch}b` }).record.label).toBe(`a${ch}b`);
    },
  );

  test('a blank label is refused with the non-empty message', () => {
    expect(() => mint({ label: '   ' })).toThrow('label must be a non-empty string');
  });
});

describe('error identity', () => {
  test('validation errors carry their name', () => {
    let error: unknown;
    try {
      mint({ label: '' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(codes.EnrollmentCodeValidationError);
    expect((error as Error).name).toBe('EnrollmentCodeValidationError');
  });

  test('the pending cap throws a limit error with its name and message', () => {
    for (let i = 0; i < codes.ENROLLMENT_CODE_MAX_PENDING; i += 1) {
      mint({ label: `code-${i}` });
    }
    let error: unknown;
    try {
      mint({ label: 'one too many' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(codes.EnrollmentCodeLimitError);
    expect((error as Error).name).toBe('EnrollmentCodeLimitError');
    expect((error as Error).message).toBe(
      'At most 100 enrollment codes can be pending at once. Revoke unused ones first.',
    );
  });

  test('exactly 99 pending codes still allows one more', () => {
    for (let i = 0; i < codes.ENROLLMENT_CODE_MAX_PENDING - 1; i += 1) {
      mint({ label: `code-${i}` });
    }
    expect(mint({ label: 'the hundredth' }).record.status).toBe('pending');
  });
});

describe('code id allocation', () => {
  test('gives up after exactly five colliding ids', () => {
    const first = mint();
    const taken = Buffer.from(first.record.codeId, 'hex');
    const real = nodeCrypto.randomBytes.bind(nodeCrypto);
    let idCalls = 0;
    vi.spyOn(nodeCrypto, 'randomBytes').mockImplementation(((size: number) => {
      if (size === codes.ENROLLMENT_CODE_ID_BYTES) {
        idCalls += 1;
        return taken;
      }
      return real(size);
    }) as typeof nodeCrypto.randomBytes);
    expect(() => mint({ label: 'collides' })).toThrow('Could not allocate an enrollment code id');
    expect(idCalls).toBe(5);
    expect(codes.listEnrollmentCodes(T0)).toHaveLength(1);
  });
});

describe('log events', () => {
  test('minting logs the id, label and expiry, never the code', () => {
    const { record, code } = mint();
    expect(mockLogInfo).toHaveBeenCalledWith(
      { codeId: record.codeId, label: record.label, expiresAt: record.expiresAt },
      'Minted agent enrollment code',
    );
    expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain(code);
  });

  test('revoking logs only the code id', () => {
    const { record } = mint();
    mockLogInfo.mockClear();
    codes.revokeEnrollmentCode(record.codeId, 'user:admin', T0);
    expect(mockLogInfo).toHaveBeenCalledWith(
      { codeId: record.codeId },
      'Revoked agent enrollment code',
    );
  });

  test('a refused revoke logs nothing', () => {
    const { record } = mint();
    codes.revokeEnrollmentCode(record.codeId, 'user:admin', T0);
    mockLogInfo.mockClear();
    codes.revokeEnrollmentCode(record.codeId, 'user:admin', T0);
    codes.revokeEnrollmentCode('ffffffffffff', 'user:admin', T0);
    expect(mockLogInfo).not.toHaveBeenCalled();
  });
});

describe('record fields', () => {
  test('a pending record carries no revoked or consumed fields at all', () => {
    mint();
    const [record] = codes.listEnrollmentCodes(T0);
    expect(Object.keys(record).sort()).toEqual([
      'codeId',
      'createdAt',
      'createdBy',
      'expiresAt',
      'label',
      'status',
    ]);
  });

  test('a revoked record carries only the revoked fields', () => {
    const { record } = mint();
    codes.revokeEnrollmentCode(record.codeId, 'user:admin', T0);
    const [listed] = codes.listEnrollmentCodes(T0);
    expect(listed.status).toBe('revoked');
    expect(listed.revokedAt).toBe(T0.toISOString());
    expect(listed.revokedBy).toBe('user:admin');
    expect('consumedAt' in listed).toBe(false);
    expect('consumedKeyId' in listed).toBe(false);
    expect('consumedAgentName' in listed).toBe(false);
  });

  test('a consumed record carries only the consumed fields', () => {
    const { record } = mint();
    codes.consumeEnrollmentCode({
      codeId: record.codeId,
      keyId: 'key-1',
      agentName: 'edge-1',
      register: () => undefined,
      now: T0,
    });
    const [listed] = codes.listEnrollmentCodes(T0);
    expect(listed.status).toBe('consumed');
    expect(listed.consumedAt).toBe(T0.toISOString());
    expect(listed.consumedKeyId).toBe('key-1');
    expect(listed.consumedAgentName).toBe('edge-1');
    expect('revokedAt' in listed).toBe(false);
    expect('revokedBy' in listed).toBe(false);
  });
});

describe('single use and expiry', () => {
  test('a code expiring exactly now cannot be consumed and reports expired', () => {
    const { record } = mint({ ttlHours: 1 });
    const expiry = new Date(record.expiresAt);
    const register = vi.fn();
    expect(
      codes.consumeEnrollmentCode({
        codeId: record.codeId,
        keyId: 'k',
        agentName: 'n',
        register,
        now: expiry,
      }),
    ).toEqual({ ok: false, reason: 'expired' });
    expect(register).not.toHaveBeenCalled();
  });

  test('a code one millisecond before expiry is still spendable', () => {
    const { record } = mint({ ttlHours: 1 });
    const justBefore = new Date(new Date(record.expiresAt).getTime() - 1);
    expect(
      codes.consumeEnrollmentCode({
        codeId: record.codeId,
        keyId: 'k',
        agentName: 'n',
        register: () => undefined,
        now: justBefore,
      }),
    ).toEqual({ ok: true });
  });

  test('a spent code reports used and lookup reports consumed with the key id', () => {
    const { record, code } = mint();
    const spend = () =>
      codes.consumeEnrollmentCode({
        codeId: record.codeId,
        keyId: 'key-1',
        agentName: 'n',
        register: () => undefined,
        now: T0,
      });
    expect(spend()).toEqual({ ok: true });
    expect(spend()).toEqual({ ok: false, reason: 'used' });
    expect(codes.lookupEnrollmentCode(code, T0)).toEqual({
      kind: 'consumed',
      codeId: record.codeId,
      consumedKeyId: 'key-1',
    });
  });

  test('a stored digest of the wrong length is invalid even for the right secret', () => {
    const { record, code } = mint();
    db.prepare('UPDATE agent_enrollment_codes SET code_hash = ? WHERE code_id = ?').run(
      'short',
      record.codeId,
    );
    expect(codes.lookupEnrollmentCode(code, T0)).toEqual({ kind: 'invalid' });
  });

  test('an empty stored digest is invalid', () => {
    const { record, code } = mint();
    db.prepare('UPDATE agent_enrollment_codes SET code_hash = ? WHERE code_id = ?').run(
      '',
      record.codeId,
    );
    expect(codes.lookupEnrollmentCode(code, T0)).toEqual({ kind: 'invalid' });
  });
});

describe('retention boundary', () => {
  function endConsumedAt(codeId: string, iso: string) {
    db.prepare('UPDATE agent_enrollment_codes SET consumed_at = ? WHERE code_id = ?').run(
      iso,
      codeId,
    );
  }

  test('a row that ended exactly at the cutoff is kept, one millisecond older goes', () => {
    const edge = mint({ label: 'edge' });
    const older = mint({ label: 'older' });
    const cutoff = T0.getTime() - codes.ENROLLMENT_CODE_RETENTION_DAYS * DAY;
    endConsumedAt(edge.record.codeId, new Date(cutoff).toISOString());
    endConsumedAt(older.record.codeId, new Date(cutoff - 1).toISOString());

    expect(codes.pruneEnrollmentCodes({ now: T0 })).toBe(1);
    expect(codes.listEnrollmentCodes(T0).map((r) => r.label)).toEqual(['edge']);
  });

  test('an explicit retentionDays overrides the default', () => {
    const row = mint({ label: 'ten days' });
    endConsumedAt(row.record.codeId, new Date(T0.getTime() - 10 * DAY).toISOString());
    expect(codes.pruneEnrollmentCodes({ now: T0, retentionDays: 30 })).toBe(0);
    expect(codes.pruneEnrollmentCodes({ now: T0, retentionDays: 5 })).toBe(1);
  });
});
