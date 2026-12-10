/**
 * Mutation-pinning tests for the API key store: literal values for the
 * timings, the credential shape and the housekeeping timers, so a test that
 * derives its expectation from the exported constant cannot hide a mutated
 * constant.
 */
import crypto from 'node:crypto';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const { mockLogWarn } = vi.hoisted(() => ({
  mockLogWarn: vi.fn(),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({
      info: vi.fn(),
      warn: mockLogWarn,
      debug: vi.fn(),
      error: vi.fn(),
    })),
  },
}));

import * as apiKey from './api-key.js';
import type { Database } from './db/driver.js';

let db: Database;

function createUserKey(overrides: Partial<apiKey.CreateApiKeyInput> = {}) {
  return apiKey.createApiKey({
    name: 'ci',
    scopes: ['read'],
    createdBy: { kind: 'user', username: 'scott' },
    ...overrides,
  });
}

function fakeIntervalHandles() {
  const handles: { ms: number; unref: ReturnType<typeof vi.fn>; callback: () => void }[] = [];
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
    callback: () => void,
    ms: number,
  ) => {
    const handle = { ms, unref: vi.fn(), callback };
    handles.push(handle);
    return handle;
  }) as unknown as typeof setInterval);
  return { handles, spy };
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  apiKey.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
});

describe('credential shape', () => {
  test('the prefix and the usage throttle are the documented literals', () => {
    expect(apiKey.API_KEY_PREFIX).toBe('ddk_');
    expect(apiKey.API_KEY_LAST_USED_THROTTLE_MS).toBe(60_000);
    expect(apiKey.API_KEY_REVOKED_RETENTION_DAYS).toBe(90);
  });

  test('a minted credential starts with the literal ddk_ prefix', () => {
    expect(createUserKey().apiKey.startsWith('ddk_')).toBe(true);
  });

  test('a credential must match the shape from its first character to its last', () => {
    const { apiKey: valid } = createUserKey();

    expect(apiKey.parseApiKey(valid)).not.toBeNull();
    expect(apiKey.parseApiKey(`x${valid}`)).toBeNull();
    expect(apiKey.parseApiKey(`Bearer ${valid}`)).toBeNull();
    expect(apiKey.parseApiKey(`${valid}x`)).toBeNull();
    expect(apiKey.parseApiKey(`${valid}\n`)).toBeNull();
    expect(apiKey.parseApiKey(`${valid}_${valid}`)).toBeNull();
  });

  test('the exported pattern is anchored at both ends', () => {
    const { apiKey: valid } = createUserKey();
    expect(apiKey.API_KEY_PATTERN.test(`x${valid}`)).toBe(false);
    expect(apiKey.API_KEY_PATTERN.test(`${valid}x`)).toBe(false);
    expect(apiKey.API_KEY_PATTERN.test(valid)).toBe(true);
  });

  test('a validation failure is named ApiKeyValidationError', () => {
    let failure: unknown;
    try {
      createUserKey({ name: '   ' });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(apiKey.ApiKeyValidationError);
    expect((failure as Error).name).toBe('ApiKeyValidationError');
  });
});

describe('credential verification', () => {
  test('compares the digests in constant time and accepts only the matching secret', () => {
    const created = createUserKey();
    const timingSafeEqual = vi.spyOn(crypto, 'timingSafeEqual');
    const parsed = apiKey.parseApiKey(created.apiKey);
    const otherSecret = 'A'.repeat(43);

    expect(apiKey.verifyApiKey(`ddk_${parsed?.keyId}_${otherSecret}`)).toBeNull();
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
    expect(apiKey.verifyApiKey(created.apiKey)?.keyId).toBe(created.record.keyId);
    expect(timingSafeEqual).toHaveBeenCalledTimes(2);
  });

  test('a revoked key with the right secret no longer verifies or reports live', () => {
    const created = createUserKey();
    apiKey.revokeApiKey(created.record.keyId, { revokedBy: 'user:scott' });

    expect(apiKey.verifyApiKey(created.apiKey)).toBeNull();
    expect(apiKey.isApiKeyLive(created.record.keyId)).toBe(false);
  });

  test('an expired key with the right secret no longer verifies', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const created = createUserKey({ expiresAt: '2026-01-01T00:00:10.000Z', now });

    expect(
      apiKey.verifyApiKey(created.apiKey, { now: new Date(now.getTime() + 9_999) }),
    ).not.toBeNull();
    expect(
      apiKey.verifyApiKey(created.apiKey, { now: new Date(now.getTime() + 10_000) }),
    ).toBeNull();
  });
});

describe('key id generation attempts', () => {
  test('tries exactly five ids before giving up', () => {
    const existing = createUserKey();
    const originalRandomBytes = crypto.randomBytes.bind(crypto);
    let idDraws = 0;
    vi.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => {
      if (size === apiKey.API_KEY_ID_BYTES) {
        idDraws += 1;
        return Buffer.from(existing.record.keyId, 'hex');
      }
      return originalRandomBytes(size);
    }) as typeof crypto.randomBytes);
    mockLogWarn.mockClear();

    expect(() => createUserKey()).toThrow('Unable to generate a unique API key id');
    expect(idDraws).toBe(5);
    expect(mockLogWarn).toHaveBeenCalledTimes(5);
  });
});

describe('lastUsedAt projection', () => {
  test('a key that was never used reports null, and a used one reports the stored time', () => {
    const created = createUserKey();
    const usedAt = new Date('2026-08-29T12:00:00.000Z');

    expect(apiKey.findApiKeyById(created.record.keyId)?.lastUsedAt).toBeNull();
    expect(apiKey.listApiKeys()[0].lastUsedAt).toBeNull();

    expect(apiKey.recordApiKeyUsage(created.record.keyId, usedAt)).toBe(true);
    expect(apiKey.findApiKeyById(created.record.keyId)?.lastUsedAt).toBe(usedAt.toISOString());
    expect(apiKey.listApiKeys()[0].lastUsedAt).toBe(usedAt.toISOString());
  });
});

describe('lastUsedAt throttle boundary', () => {
  test('writes through at exactly 60 seconds and buffers one millisecond earlier', () => {
    const created = createUserKey();
    const start = Date.parse('2026-08-29T12:00:00.000Z');

    expect(apiKey.recordApiKeyUsage(created.record.keyId, new Date(start))).toBe(true);
    expect(apiKey.recordApiKeyUsage(created.record.keyId, new Date(start + 59_999))).toBe(false);
    expect(apiKey.recordApiKeyUsage(created.record.keyId, new Date(start + 60_000))).toBe(true);
  });
});

describe('housekeeping timers', () => {
  test('runs the prune timer hourly and the usage flush timer every minute, both unref-ed', () => {
    const { handles } = fakeIntervalHandles();

    apiKey.createCollections(db);

    expect(handles.map((handle) => handle.ms)).toStrictEqual([3_600_000, 60_000]);
    for (const handle of handles) {
      expect(handle.unref).toHaveBeenCalledTimes(1);
    }
  });

  test('restarting the collections clears the previous timers instead of stacking them', () => {
    vi.useFakeTimers();
    const localDb = createMigratedMemoryDatabase();
    try {
      apiKey.createCollections(localDb);
      expect(vi.getTimerCount()).toBe(2);

      apiKey.createCollections(localDb);
      apiKey.createCollections(localDb);
      expect(vi.getTimerCount()).toBe(2);
    } finally {
      localDb.close();
    }
  });

  test('prunes revoked keys on the hour and not a millisecond before', () => {
    vi.useFakeTimers();
    const localDb = createMigratedMemoryDatabase();
    try {
      apiKey.createCollections(localDb);
      const created = createUserKey({ name: 'stale' });
      localDb
        .prepare('UPDATE api_keys SET revoked_at = ? WHERE key_id = ?')
        .run('2020-01-01T00:00:00.000Z', created.record.keyId);

      vi.advanceTimersByTime(3_599_999);
      expect(apiKey.findApiKeyById(created.record.keyId)).not.toBeNull();

      vi.advanceTimersByTime(1);
      expect(apiKey.findApiKeyById(created.record.keyId)).toBeNull();
    } finally {
      localDb.close();
    }
  });

  test('flushes buffered usage every minute and not a millisecond before', () => {
    vi.useFakeTimers();
    const localDb = createMigratedMemoryDatabase();
    try {
      apiKey.createCollections(localDb);
      const created = createUserKey();
      const start = Date.parse('2026-08-29T12:00:00.000Z');
      apiKey.recordApiKeyUsage(created.record.keyId, new Date(start));
      apiKey.recordApiKeyUsage(created.record.keyId, new Date(start + 5_000));
      const storedLastUsed = () =>
        localDb
          .prepare('SELECT last_used_at FROM api_keys WHERE key_id = ?')
          .get(created.record.keyId)?.last_used_at;

      vi.advanceTimersByTime(59_999);
      expect(storedLastUsed()).toBe(new Date(start).toISOString());

      vi.advanceTimersByTime(1);
      expect(storedLastUsed()).toBe(new Date(start + 5_000).toISOString());
    } finally {
      localDb.close();
    }
  });
});

describe('retention boundary', () => {
  test('keeps a key revoked exactly at the cutoff and prunes one millisecond older', () => {
    const now = new Date('2026-08-29T00:00:00.000Z');
    const cutoffMs = now.getTime() - 90 * 24 * 60 * 60 * 1000;
    const atCutoff = createUserKey({ name: 'at-cutoff' }).record.keyId;
    const older = createUserKey({ name: 'older' }).record.keyId;
    const setRevoked = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE key_id = ?');
    setRevoked.run(new Date(cutoffMs).toISOString(), atCutoff);
    setRevoked.run(new Date(cutoffMs - 1).toISOString(), older);

    expect(apiKey.pruneRevokedApiKeys({ now })).toBe(1);
    expect(apiKey.findApiKeyById(atCutoff)).not.toBeNull();
    expect(apiKey.findApiKeyById(older)).toBeNull();
  });
});
