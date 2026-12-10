/**
 * Mutation guards for the TOTP flat store: error messages, the recovery digest
 * format, expiry boundaries, version arithmetic on rebind and the offline marker
 * key range. Real node:sqlite databases, as in totp.test.ts.
 */
import {
  digestRecoveryCode,
  encryptTotpSeed,
  generateRecoveryCodes,
  generateTotpSeed,
  parseTotpKeyring,
  type TotpSeedBinding,
  totpCounterAt,
} from '../api/totp-crypto.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';

const { mockLog } = vi.hoisted(() => ({
  mockLog: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('../log/index.js', () => ({ default: { child: vi.fn(() => mockLog) } }));

import * as totp from './totp.js';

const NOW = new Date('2026-10-03T12:00:00.000Z');
const CONFIRM_COUNTER = totpCounterAt(NOW.getTime()) - 1;
const LATER = new Date(NOW.getTime() + 60 * 60 * 1000);
const keyring = parseTotpKeyring(
  JSON.stringify({ k1: Buffer.alloc(32, 1).toString('base64') }),
  'k1',
);

let db: Database;

function bindingFor(subjectId: string, rowId: string): TotpSeedBinding {
  return {
    subjectId,
    rowId,
    schemaVersion: 1,
    algorithm: 'SHA1',
    digits: 6,
    periodSeconds: 30,
    allowedSkewSteps: 1,
  };
}

function enrollmentFor(
  subjectId = 'subject-a',
  overrides: Partial<totp.TotpEnrollmentRecord> = {},
): totp.TotpEnrollmentRecord {
  const enrollmentId = overrides.enrollmentId ?? `enrollment-${subjectId}`;
  return {
    schemaVersion: 1,
    enrollmentId,
    subjectId,
    providerId: 'basic.one',
    username: 'scott',
    expectedFactorVersion: 0,
    replacesFactorId: null,
    ...encryptTotpSeed(generateTotpSeed(), bindingFor(subjectId, enrollmentId), keyring),
    createdAt: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + 10 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function factorFor(enrollment: totp.TotpEnrollmentRecord): totp.NewTotpFactor {
  const factorId = `factor-${enrollment.subjectId}`;
  return {
    schemaVersion: 1,
    factorId,
    subjectId: enrollment.subjectId,
    providerId: enrollment.providerId,
    username: enrollment.username,
    ...encryptTotpSeed(generateTotpSeed(), bindingFor(enrollment.subjectId, factorId), keyring),
    algorithm: 'SHA1',
    digits: 6,
    periodSeconds: 30,
    allowedSkewSteps: 1,
    createdAt: NOW.toISOString(),
    activatedAt: NOW.toISOString(),
  };
}

function activateWith(
  enrollment: totp.TotpEnrollmentRecord,
  digests: readonly string[],
  now: Date = NOW,
) {
  return totp.activateEnrollment({
    enrollmentId: enrollment.enrollmentId,
    acceptedCounter: CONFIRM_COUNTER,
    factor: factorFor(enrollment),
    recoveryCodeDigests: digests,
    now,
  });
}

function activate(subjectId = 'subject-a') {
  const enrollment = enrollmentFor(subjectId);
  totp.createEnrollment(enrollment, NOW);
  const codes = generateRecoveryCodes();
  const result = activateWith(enrollment, codes.map(digestRecoveryCode));
  return { enrollment, factor: factorFor(enrollment), result };
}

function expectCode(fn: () => unknown, code: string) {
  expect(fn).toThrow(expect.objectContaining({ name: 'TotpStoreError', code }));
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  totp.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('store error messages', () => {
  test.each([
    ['NOT_INITIALIZED', 'totp collection not initialized'],
    ['INVALID_ARGUMENT', 'Invalid TOTP store argument'],
    ['ENROLLMENT_PENDING', 'A TOTP enrollment is already pending for this subject'],
    ['ENROLLMENT_NOT_FOUND', 'TOTP enrollment not found'],
    ['ENROLLMENT_EXPIRED', 'TOTP enrollment expired'],
    ['VERSION_CONFLICT', 'TOTP factor version changed'],
    ['BINDING_MISMATCH', 'TOTP factor does not match its enrollment'],
    ['FACTOR_NOT_FOUND', 'TOTP factor not found'],
    ['SUBJECT_HAS_FACTOR', 'The subject already has a TOTP factor'],
    ['GENERATION_CONFLICT', 'TOTP recovery code generation changed'],
  ] as const)('%s carries its fixed message and name', (code, message) => {
    const error = new totp.TotpStoreError(code);
    expect(error.message).toBe(message);
    expect(error.code).toBe(code);
    expect(error.name).toBe('TotpStoreError');
    expect(error).toBeInstanceOf(Error);
  });
});

describe('recovery digest format at activation', () => {
  const valid = () => digestRecoveryCode(generateRecoveryCodes()[0]);

  test('a genuine digest is accepted', () => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    expect(() => activateWith(enrollment, [valid()])).not.toThrow();
  });

  test('a 64 character lowercase hex string is accepted', () => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    expect(() => activateWith(enrollment, ['0123456789abcdef'.repeat(4)])).not.toThrow();
  });

  test.each([
    ['leading junk', () => `x${valid()}`],
    ['trailing junk', () => `${valid()}x`],
    ['one character short', () => valid().slice(1)],
    ['a single character', () => 'a'],
    ['uppercase hex', () => 'A'.repeat(64)],
    ['non-hex of the right length', () => 'g'.repeat(64)],
    ['a newline-terminated digest', () => `${valid()}\n`],
  ])('%s is refused and nothing is written', (_name, make) => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    const digest = make();
    expectCode(() => activateWith(enrollment, [digest]), 'INVALID_ARGUMENT');
    expect(totp.getFactorBySubject('subject-a')).toBeUndefined();
  });

  test('one bad digest among good ones refuses the whole set', () => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    expectCode(() => activateWith(enrollment, [valid(), valid(), 'nope']), 'INVALID_ARGUMENT');
    expect(totp.getFactorBySubject('subject-a')).toBeUndefined();
  });
});

describe('createEnrollment expiry validation', () => {
  test.each([
    ['text that is not a date', 'not-a-date'],
    ['an empty string', ''],
    ['a non-canonical date', '2026-10-03T12:10:00Z'],
    ['a date-only value', '2026-10-03'],
  ])('refuses %s with INVALID_ARGUMENT, not a RangeError', (_name, expiresAt) => {
    expectCode(
      () => totp.createEnrollment(enrollmentFor('subject-a', { expiresAt }), NOW),
      'INVALID_ARGUMENT',
    );
    expect(totp.getEnrollmentBySubject('subject-a', NOW)).toBeUndefined();
  });
});

describe('enrollment expiry boundary', () => {
  const expiresAt = new Date(NOW.getTime() + 10 * 60 * 1000);

  test('an enrollment is gone at the exact instant it expires', () => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    expect(totp.getEnrollment(enrollment.enrollmentId, expiresAt)).toBeUndefined();
    expect(totp.getEnrollmentIncludingExpired(enrollment.enrollmentId)).toBeUndefined();
  });

  test('an enrollment is still live one millisecond before it expires', () => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    const justBefore = new Date(expiresAt.getTime() - 1);
    expect(totp.getEnrollment(enrollment.enrollmentId, justBefore)?.enrollmentId).toBe(
      enrollment.enrollmentId,
    );
    expect(totp.getEnrollmentBySubject('subject-a', justBefore)?.enrollmentId).toBe(
      enrollment.enrollmentId,
    );
  });

  test('lookup by subject also drops it at the exact expiry instant', () => {
    totp.createEnrollment(enrollmentFor(), NOW);
    expect(totp.getEnrollmentBySubject('subject-a', expiresAt)).toBeUndefined();
  });

  test('activation is refused at the exact expiry instant', () => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    expectCode(() => activateWith(enrollment, [], expiresAt), 'ENROLLMENT_EXPIRED');
    expect(totp.getFactorBySubject('subject-a')).toBeUndefined();
  });

  test('activation succeeds one millisecond before the expiry instant', () => {
    const enrollment = enrollmentFor();
    totp.createEnrollment(enrollment, NOW);
    expect(() => activateWith(enrollment, [], new Date(expiresAt.getTime() - 1))).not.toThrow();
    expect(totp.getFactorBySubject('subject-a')).toBeDefined();
  });
});

describe('rebind version arithmetic', () => {
  function rebindSource() {
    const { factor } = activate('subject-a');
    const stored = totp.getFactor(factor.factorId) as totp.TotpFactorRecord;
    return {
      factorId: factor.factorId,
      input: {
        factorId: factor.factorId,
        from: stored,
        subjectId: 'subject-new',
        providerId: 'basic.renamed',
        username: 'scott-renamed',
        secret: encryptTotpSeed(
          generateTotpSeed(),
          bindingFor('subject-new', factor.factorId),
          keyring,
        ),
        now: LATER,
      },
    };
  }

  test('a source subject version above the factor version wins', () => {
    const { input } = rebindSource();
    db.prepare('UPDATE totp_subject_versions SET factor_version = 7 WHERE subject_id = ?').run(
      'subject-a',
    );
    const moved = totp.rebindFactor(input);
    expect(moved.factorVersion).toBe(8);
    expect(totp.getSubjectVersion('subject-new')).toBe(8);
    expect(totp.getSubjectVersion('subject-a')).toBe(8);
  });

  test('a factor version above the source subject version wins', () => {
    const { factorId, input } = rebindSource();
    db.prepare('UPDATE totp_factors SET factor_version = 9 WHERE factor_id = ?').run(factorId);
    const moved = totp.rebindFactor(input);
    expect(moved.factorVersion).toBe(10);
    expect(totp.getSubjectVersion('subject-new')).toBe(10);
    expect(totp.getSubjectVersion('subject-a')).toBe(10);
  });
});

describe('offline marker key range', () => {
  const operation: totp.TotpOfflineOperation = {
    operation: 'remove',
    subjectId: 'subject-a',
    factorId: 'factor-a',
    at: '2026-10-05T08:00:00.000Z',
  };
  const insertMetadata = (key: string, value: string) =>
    db
      .prepare('INSERT INTO store_metadata (key, value, updated_at) VALUES (?, ?, ?)')
      .run(key, value, NOW.toISOString());

  test('a recorded marker is counted and consumed', () => {
    totp.recordOfflineOperation(operation);
    expect(totp.countPendingOfflineOperations()).toBe(1);
    const seen: totp.TotpOfflineOperation[] = [];
    expect(totp.consumeOfflineOperations((op) => seen.push(op))).toEqual({
      recorded: 1,
      discarded: 0,
    });
    expect(seen).toEqual([operation]);
  });

  test('neighbouring metadata keys are neither counted, consumed nor deleted', () => {
    const neighbours = [
      'totp-offline-operation',
      'totp-offline-operation;x',
      'totp-offline-operatio:x',
      'totp-offline-operation9',
      'totp-offline-operation-x',
    ];
    for (const key of neighbours) {
      insertMetadata(key, JSON.stringify(operation));
    }
    totp.recordOfflineOperation(operation);

    expect(totp.countPendingOfflineOperations()).toBe(1);
    const seen: totp.TotpOfflineOperation[] = [];
    expect(totp.consumeOfflineOperations((op) => seen.push(op))).toEqual({
      recorded: 1,
      discarded: 0,
    });
    expect(seen).toHaveLength(1);
    const left = db
      .prepare("SELECT key FROM store_metadata WHERE key LIKE 'totp-offline-operatio%'")
      .all()
      .map((row) => String(row.key))
      .sort();
    expect(left).toEqual([...neighbours].sort());
  });

  test('a marker whose value is JSON null is discarded, not handed on', () => {
    insertMetadata('totp-offline-operation:null', 'null');
    const seen: totp.TotpOfflineOperation[] = [];
    expect(totp.consumeOfflineOperations((op) => seen.push(op))).toEqual({
      recorded: 0,
      discarded: 1,
    });
    expect(seen).toEqual([]);
    expect(totp.countPendingOfflineOperations()).toBe(0);
  });

  test('a marker whose value is a JSON array is discarded', () => {
    insertMetadata('totp-offline-operation:array', '[]');
    expect(totp.consumeOfflineOperations(() => undefined)).toEqual({ recorded: 0, discarded: 1 });
  });
});

describe('unused recovery code count', () => {
  test('counts only unused codes of the current generation and is 0 for an unknown factor', () => {
    const { factor } = activate();
    expect(totp.countUnusedRecoveryCodes(factor.factorId)).toBe(10);
    const first = totp.listRecoveryCodes(factor.factorId)[0];
    expect(totp.markRecoveryCodeUsed(first.codeId, NOW)).toBe(true);
    expect(totp.countUnusedRecoveryCodes(factor.factorId)).toBe(9);
    expect(totp.countUnusedRecoveryCodes('no-such-factor')).toBe(0);
  });
});
