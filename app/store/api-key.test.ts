/**
 * Tests for the API key store.
 */
import crypto from 'node:crypto';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const { mockLogInfo, mockLogWarn } = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({
      info: mockLogInfo,
      warn: mockLogWarn,
      debug: vi.fn(),
      error: vi.fn(),
    })),
  },
}));

import * as apiKey from './api-key.js';
import type { Database, Row } from './db/driver.js';

let db: Database;

function rawRow(keyId: string): Row | undefined {
  return db.prepare('SELECT * FROM api_keys WHERE key_id = ?').get(keyId);
}

function rawScopes(keyId: string): string[] {
  return db
    .prepare('SELECT scope FROM api_key_scope WHERE key_id = ? ORDER BY rowid')
    .all(keyId)
    .map((row) => String(row.scope));
}

function createUserKey(overrides: Partial<apiKey.CreateApiKeyInput> = {}) {
  return apiKey.createApiKey({
    name: 'ci',
    scopes: ['read'],
    createdBy: { kind: 'user', username: 'scott' },
    ...overrides,
  });
}

/**
 * A fresh module instance with no collection created, for the paths that must
 * survive being called before store init.
 */
async function loadUninitializedModule() {
  vi.resetModules();
  return import('./api-key.js');
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  apiKey.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('credential format', () => {
  test('mints a ddk_ credential whose two halves match the documented shape', () => {
    const created = createUserKey();
    expect(created.apiKey.startsWith(apiKey.API_KEY_PREFIX)).toBe(true);
    expect(created.apiKey).toMatch(apiKey.API_KEY_PATTERN);

    const parsed = apiKey.parseApiKey(created.apiKey);
    expect(parsed).not.toBeNull();
    expect(parsed?.keyId).toBe(created.record.keyId);
    expect(parsed?.keyId).toHaveLength(apiKey.API_KEY_ID_BYTES * 2);
    // 32 bytes base64url is 43 characters with no padding.
    expect(parsed?.secret).toHaveLength(43);
    expect(Buffer.from(parsed?.secret ?? '', 'base64url')).toHaveLength(
      apiKey.API_KEY_SECRET_BYTES,
    );
  });

  test('generates 10k credentials with no key id collision and no repeated secret', () => {
    const keyIds = new Set<string>();
    const secrets = new Set<string>();

    for (let index = 0; index < 10_000; index += 1) {
      const keyId = crypto.randomBytes(apiKey.API_KEY_ID_BYTES).toString('hex');
      const secret = crypto.randomBytes(apiKey.API_KEY_SECRET_BYTES).toString('base64url');
      expect(`ddk_${keyId}_${secret}`).toMatch(apiKey.API_KEY_PATTERN);
      keyIds.add(keyId);
      secrets.add(secret);
    }

    expect(keyIds.size).toBe(10_000);
    expect(secrets.size).toBe(10_000);
  });

  test('never persists the secret, only its digest', () => {
    const created = createUserKey();
    const secret = apiKey.parseApiKey(created.apiKey)?.secret ?? '';

    const stored = rawRow(created.record.keyId);
    expect(stored?.secret_hash).toBe(apiKey.hashApiKeySecret(secret));
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(JSON.stringify(db.prepare('SELECT * FROM api_keys').all())).not.toContain(secret);
  });

  test('rejects anything that is not exactly the ddk_ shape', () => {
    const created = createUserKey();
    const valid = created.apiKey;

    expect(apiKey.parseApiKey('')).toBeNull();
    expect(apiKey.parseApiKey('Bearer something')).toBeNull();
    expect(apiKey.parseApiKey(valid.replace('ddk_', 'dkk_'))).toBeNull();
    // Truncated secret.
    expect(apiKey.parseApiKey(valid.slice(0, -1))).toBeNull();
    // Uppercase hex in the key id.
    expect(apiKey.parseApiKey(valid.replace(/^ddk_(.{12})/, 'ddk_ABCDEF012345'))).toBeNull();
    expect(apiKey.parseApiKey(`${valid} `)).toBeNull();
  });

  test('parses a secret containing base64url underscores', () => {
    const created = createUserKey();
    const keyId = created.record.keyId;
    const secret = `${'_'.repeat(43)}`;

    expect(apiKey.parseApiKey(`ddk_${keyId}_${secret}`)).toEqual({ keyId, secret });
  });
});

describe('record shape', () => {
  test('stores a flat, migration-ready record with scopes in a join table', () => {
    const created = createUserKey({ name: '  release dashboard  ', scopes: ['read', 'read'] });
    const stored = rawRow(created.record.keyId);

    expect(stored?.schema_version).toBe(apiKey.API_KEY_SCHEMA_VERSION);
    expect(stored?.name).toBe('release dashboard');
    expect(rawScopes(created.record.keyId)).toEqual(['read']);
    expect(stored?.created_by).toBe('user:scott');
    expect(stored?.parent_key_id).toBeNull();
    expect(stored?.expires_at).toBeNull();
    expect(stored?.last_used_at).toBeNull();
    expect(stored?.revoked_at).toBeNull();
    expect(typeof stored?.created_at).toBe('string');

    // Every field is a scalar or an array of scalars — no nested objects.
    const found = apiKey.findApiKeyById(created.record.keyId);
    for (const [field, value] of Object.entries(found as unknown as Record<string, unknown>)) {
      if (field === 'scopes') {
        expect((value as unknown[]).every((entry: unknown) => typeof entry === 'string')).toBe(
          true,
        );
        continue;
      }
      expect(['string', 'number', 'object']).toContain(typeof value);
      expect(typeof value === 'object' ? value : 'scalar').not.toEqual({});
    }
  });

  test('persists and projects an optional per-key rate limit maximum', () => {
    const created = createUserKey({ rateLimitMax: 250 });
    const stored = rawRow(created.record.keyId);

    expect(stored?.rate_limit_max).toBe(250);
    expect(created.record.rateLimitMax).toBe(250);
    expect(apiKey.findApiKeyById(created.record.keyId)?.rateLimitMax).toBe(250);
    expect(apiKey.listApiKeys()[0].rateLimitMax).toBe(250);
  });

  test('leaves the optional per-key rate limit maximum absent when omitted', () => {
    const created = createUserKey();
    const stored = rawRow(created.record.keyId);

    expect(stored?.rate_limit_max).toBeNull();
    expect(created.record).not.toHaveProperty('rateLimitMax');
    expect(apiKey.findApiKeyById(created.record.keyId)).not.toHaveProperty('rateLimitMax');
  });

  test('hands back copies rather than live rows', () => {
    const created = createUserKey();

    const projected = apiKey.findApiKeyById(created.record.keyId);
    expect(projected).not.toBeNull();
    expect(projected).not.toHaveProperty('revokedBy');

    (projected as apiKey.ApiKeyRecord).name = 'tampered';
    (projected as apiKey.ApiKeyRecord).scopes.push('admin');
    expect(apiKey.findApiKeyById(created.record.keyId)?.name).toBe('ci');
    expect(apiKey.findApiKeyById(created.record.keyId)?.scopes).toEqual(['read']);
  });

  test('carries revokedBy once the key is revoked', () => {
    const created = createUserKey();
    apiKey.revokeApiKey(created.record.keyId, { revokedBy: 'user:scott' });

    expect(apiKey.findApiKeyById(created.record.keyId)?.revokedBy).toBe('user:scott');
  });

  test('records an api-key creator as its parent', () => {
    const parent = createUserKey({ name: 'bootstrap', scopes: ['api-keys:manage'] });
    const child = apiKey.createApiKey({
      name: 'minted',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: parent.record.keyId },
    });

    expect(child.record.createdBy).toBe(`api-key:${parent.record.keyId}`);
    expect(child.record.parentKeyId).toBe(parent.record.keyId);
  });
});

describe('createApiKey owner', () => {
  test('a local user owns by name and records no display name', () => {
    const created = createUserKey({ createdBy: { kind: 'user', username: ' scott ' } });

    expect(created.record.createdBy).toBe('user:scott');
    expect(created.record).not.toHaveProperty('createdByName');
    expect(apiKey.findApiKeyById(created.record.keyId)).not.toHaveProperty('createdByName');
  });

  test('an OIDC identity owns by id, keeps the trimmed name for display and reads it back', () => {
    const created = createUserKey({
      createdBy: { kind: 'user', username: ' olive ', identityId: 'id-olive' },
    });

    expect(created.record).toMatchObject({
      createdBy: 'user:oidc:id-olive',
      createdByName: 'olive',
    });
    expect(apiKey.findApiKeyById(created.record.keyId)).toMatchObject({
      createdBy: 'user:oidc:id-olive',
      createdByName: 'olive',
    });
  });

  test('a child key records its parent and no display name', () => {
    const parent = createUserKey({
      createdBy: { kind: 'user', username: 'olive', identityId: 'id-olive' },
    });
    const child = createUserKey({ createdBy: { kind: 'api-key', keyId: parent.record.keyId } });

    expect(child.record).not.toHaveProperty('createdByName');
  });
});

describe('createApiKey validation', () => {
  test('rejects an empty or whitespace-only name', () => {
    expect(() => createUserKey({ name: '   ' })).toThrow(apiKey.ApiKeyValidationError);
    expect(() => createUserKey({ name: '' })).toThrow('API key name must not be empty');
  });

  test('rejects a name longer than 64 characters and accepts one exactly 64 long', () => {
    expect(() => createUserKey({ name: 'a'.repeat(65) })).toThrow(
      'API key name must be at most 64 characters',
    );
    expect(createUserKey({ name: 'a'.repeat(64) }).record.name).toHaveLength(64);
  });

  test('rejects a scope list that is empty or not an array', () => {
    expect(() => createUserKey({ scopes: [] })).toThrow('API key scopes must be a non-empty array');
    expect(() => createUserKey({ scopes: 'read' as unknown as string[] })).toThrow(
      'API key scopes must be a non-empty array',
    );
  });

  test('rejects an empty scope entry', () => {
    expect(() => createUserKey({ scopes: ['read', '  '] })).toThrow(
      'API key scopes must not contain empty entries',
    );
  });

  test('rejects an expiry that is unparseable or not in the future', () => {
    const now = new Date('2026-08-29T12:00:00.000Z');
    expect(() => createUserKey({ expiresAt: 'not-a-date', now })).toThrow(
      'API key expiresAt must be an ISO-8601 timestamp',
    );
    expect(() => createUserKey({ expiresAt: '2026-08-29T12:00:00.000Z', now })).toThrow(
      'API key expiresAt must be in the future',
    );
    expect(() => createUserKey({ expiresAt: '2020-01-01T00:00:00.000Z', now })).toThrow(
      'API key expiresAt must be in the future',
    );
  });

  test.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '100' as unknown as number,
    null as unknown as number,
  ])('rejects an invalid rateLimitMax value %p', (rateLimitMax) => {
    expect(() => createUserKey({ rateLimitMax })).toThrow(
      'API key rateLimitMax must be a positive safe integer',
    );
  });

  test('accepts the smallest and largest safe rateLimitMax values', () => {
    expect(createUserKey({ rateLimitMax: 1 }).record.rateLimitMax).toBe(1);
    expect(createUserKey({ rateLimitMax: Number.MAX_SAFE_INTEGER }).record.rateLimitMax).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  test('normalizes a future expiry and accepts an absent one', () => {
    const now = new Date('2026-08-29T12:00:00.000Z');
    expect(createUserKey({ expiresAt: '2026-12-31T00:00:00Z', now }).record.expiresAt).toBe(
      '2026-12-31T00:00:00.000Z',
    );
    expect(createUserKey({ expiresAt: null, now }).record.expiresAt).toBeNull();
    expect(createUserKey({ now }).record.expiresAt).toBeNull();
  });

  test('rejects an empty creator username', () => {
    expect(() => createUserKey({ createdBy: { kind: 'user', username: ' ' } })).toThrow(
      'API key creator username must not be empty',
    );
  });

  test('rejects a parent key that does not exist', () => {
    expect(() => createUserKey({ createdBy: { kind: 'api-key', keyId: 'aaaaaaaaaaaa' } })).toThrow(
      'Parent API key aaaaaaaaaaaa does not exist',
    );
  });

  test('throws when the collection has not been created', async () => {
    const uninitialized = await loadUninitializedModule();
    expect(() =>
      uninitialized.createApiKey({
        name: 'ci',
        scopes: ['read'],
        createdBy: { kind: 'user', username: 'scott' },
      }),
    ).toThrow('api-keys collection not initialized');
  });
});

describe('key id generation', () => {
  test('retries when a generated key id collides', () => {
    const existing = createUserKey();
    const originalRandomBytes = crypto.randomBytes.bind(crypto);
    const queued = [existing.record.keyId, 'abcdef012345'];
    const spy = vi
      .spyOn(crypto, 'randomBytes')
      .mockImplementation(((size: number) =>
        size === apiKey.API_KEY_ID_BYTES && queued.length > 0
          ? Buffer.from(queued.shift() as string, 'hex')
          : originalRandomBytes(size)) as typeof crypto.randomBytes);

    try {
      expect(createUserKey().record.keyId).toBe('abcdef012345');
      expect(mockLogWarn).toHaveBeenCalledWith(
        { keyId: existing.record.keyId },
        'Generated API key id collided with an existing key, retrying',
      );
    } finally {
      spy.mockRestore();
    }
  });

  test('gives up rather than minting a duplicate key id', () => {
    const existing = createUserKey();
    const originalRandomBytes = crypto.randomBytes.bind(crypto);
    const spy = vi
      .spyOn(crypto, 'randomBytes')
      .mockImplementation(((size: number) =>
        size === apiKey.API_KEY_ID_BYTES
          ? Buffer.from(existing.record.keyId, 'hex')
          : originalRandomBytes(size)) as typeof crypto.randomBytes);

    try {
      expect(() => createUserKey()).toThrow('Unable to generate a unique API key id');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('verifyApiKey', () => {
  test('accepts the credential it minted', () => {
    const created = createUserKey();
    const verified = apiKey.verifyApiKey(created.apiKey);

    expect(verified?.keyId).toBe(created.record.keyId);
    expect(verified?.scopes).toEqual(['read']);
  });

  test('returns null for malformed, unknown, wrong-secret, revoked and expired alike', () => {
    const created = createUserKey();
    const parsed = apiKey.parseApiKey(created.apiKey);
    const otherSecret = crypto.randomBytes(apiKey.API_KEY_SECRET_BYTES).toString('base64url');

    expect(apiKey.verifyApiKey('garbage')).toBeNull();
    expect(apiKey.verifyApiKey(`ddk_ffffffffffff_${parsed?.secret}`)).toBeNull();
    expect(apiKey.verifyApiKey(`ddk_${parsed?.keyId}_${otherSecret}`)).toBeNull();

    const expiring = createUserKey({
      name: 'expiring',
      expiresAt: '2026-09-01T00:00:00.000Z',
      now: new Date('2026-08-29T00:00:00.000Z'),
    });
    expect(
      apiKey.verifyApiKey(expiring.apiKey, { now: new Date('2026-08-30T00:00:00.000Z') }),
    ).not.toBeNull();
    expect(
      apiKey.verifyApiKey(expiring.apiKey, { now: new Date('2026-09-01T00:00:00.000Z') }),
    ).toBeNull();

    apiKey.revokeApiKey(created.record.keyId, { revokedBy: 'user:scott' });
    expect(apiKey.verifyApiKey(created.apiKey)).toBeNull();
  });

  test('returns null when the stored digest is the wrong length', () => {
    const created = createUserKey();
    db.prepare('UPDATE api_keys SET secret_hash = ? WHERE key_id = ?').run(
      Buffer.from('short').toString('base64'),
      created.record.keyId,
    );

    expect(apiKey.verifyApiKey(created.apiKey)).toBeNull();
  });

  test('returns null before the store is initialized', async () => {
    const uninitialized = await loadUninitializedModule();
    expect(uninitialized.verifyApiKey(`ddk_abcdef012345_${'a'.repeat(43)}`)).toBeNull();
    expect(uninitialized.findApiKeyById('abcdef012345')).toBeNull();
    expect(uninitialized.listApiKeys()).toEqual([]);
  });
});

describe('verifyApiKey ancestry', () => {
  /**
   * Revocation cascades, so a live key under a revoked one should not exist.
   * It can: the cascade writes one row at a time inside a single transaction,
   * but the store file itself can be hand-edited, so authentication has to
   * answer for the whole chain rather than trust that the cascade finished.
   */
  function revokeWithoutCascade(keyId: string, revokedIso = '2026-09-01T00:00:00.000Z') {
    db.prepare('UPDATE api_keys SET revoked_at = ?, revoked_by = ? WHERE key_id = ?').run(
      revokedIso,
      'user:scott',
      keyId,
    );
  }

  function setStoredParent(keyId: string, parentKeyId: string | null) {
    db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE key_id = ?').run(parentKeyId, keyId);
  }

  function mintChild(parentKeyId: string, overrides: Partial<apiKey.CreateApiKeyInput> = {}) {
    return apiKey.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: parentKeyId },
      ...overrides,
    });
  }

  test('accepts a key whose whole chain is live', () => {
    const root = createUserKey({ name: 'root' });
    const child = mintChild(root.record.keyId);
    const grandchild = mintChild(child.record.keyId, { name: 'grandchild' });

    expect(apiKey.verifyApiKey(grandchild.apiKey)?.keyId).toBe(grandchild.record.keyId);
  });

  test('never walks for a key minted from a session, which has no ancestry', () => {
    const created = createUserKey();

    expect(created.record.parentKeyId).toBeNull();
    expect(apiKey.verifyApiKey(created.apiKey)).not.toBeNull();
  });

  test.each([
    ['the parent', 1],
    ['the grandparent', 2],
  ])('refuses a live key when %s is revoked but the cascade did not reach it', (_label, depth) => {
    const root = createUserKey({ name: 'root' });
    const child = mintChild(root.record.keyId);
    const grandchild = mintChild(child.record.keyId, { name: 'grandchild' });

    revokeWithoutCascade(depth === 1 ? child.record.keyId : root.record.keyId);

    expect(apiKey.verifyApiKey(grandchild.apiKey)).toBeNull();
  });

  test('refuses a live key when an ancestor has expired', () => {
    // Minted against a fixed clock: both expiries are literal dates, and createApiKey
    // rejects an expiry that is not in the future of the clock it is given.
    const now = new Date('2026-09-01T00:00:00.000Z');
    const root = createUserKey({ name: 'root', expiresAt: '2026-10-01T00:00:00.000Z', now });
    const child = mintChild(root.record.keyId, { expiresAt: '2026-12-01T00:00:00.000Z', now });

    // The API refuses a child that outlives its parent; the store does not, so
    // this is the state a hand-edited store file can hold.
    expect(
      apiKey.verifyApiKey(child.apiKey, { now: new Date('2026-09-15T00:00:00.000Z') }),
    ).not.toBeNull();
    expect(
      apiKey.verifyApiKey(child.apiKey, { now: new Date('2026-11-01T00:00:00.000Z') }),
    ).toBeNull();
  });

  test('refuses a key whose parent is no longer in the store', () => {
    const root = createUserKey({ name: 'root' });
    const child = mintChild(root.record.keyId);
    db.prepare('DELETE FROM api_keys WHERE key_id = ?').run(root.record.keyId);

    expect(apiKey.verifyApiKey(child.apiKey)).toBeNull();
  });

  test('refuses a key whose ancestry loops, rather than walking it forever', () => {
    const root = createUserKey({ name: 'root' });
    const child = mintChild(root.record.keyId);
    // A real stored cycle, not a mutated projection: the walk has to terminate
    // on the table the process actually reads.
    setStoredParent(root.record.keyId, child.record.keyId);

    expect(apiKey.verifyApiKey(child.apiKey)).toBeNull();
  });
});

describe('isApiKeyLive', () => {
  const NOW = new Date('2026-09-01T00:00:00.000Z');

  test('is true for a key that is unrevoked, unexpired and has live ancestry', () => {
    const root = createUserKey({ name: 'root' });
    const child = apiKey.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });

    expect(apiKey.isApiKeyLive(child.record.keyId)).toBe(true);
  });

  test('is false for a key that is unknown, revoked or expired', () => {
    const revoked = createUserKey({ name: 'revoked' });
    apiKey.revokeApiKey(revoked.record.keyId, { revokedBy: 'user:scott' });
    const expiring = createUserKey({
      name: 'expiring',
      expiresAt: '2026-10-01T00:00:00.000Z',
      now: NOW,
    });

    expect(apiKey.isApiKeyLive('000000000000')).toBe(false);
    expect(apiKey.isApiKeyLive(revoked.record.keyId)).toBe(false);
    expect(apiKey.isApiKeyLive(expiring.record.keyId, new Date('2026-09-15T00:00:00.000Z'))).toBe(
      true,
    );
    expect(apiKey.isApiKeyLive(expiring.record.keyId, new Date('2026-10-01T00:00:00.000Z'))).toBe(
      false,
    );
  });

  test('is false when an ancestor was revoked without the cascade reaching the child', () => {
    const root = createUserKey({ name: 'root' });
    const child = apiKey.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });
    db.prepare('UPDATE api_keys SET revoked_at = ?, revoked_by = ? WHERE key_id = ?').run(
      '2026-09-01T00:00:00.000Z',
      'user:scott',
      root.record.keyId,
    );

    expect(apiKey.isApiKeyLive(child.record.keyId)).toBe(false);
  });
});

describe('isApiKeyExpired', () => {
  const base = {
    schemaVersion: 1,
    keyId: 'abcdef012345',
    name: 'ci',
    secretHash: '',
    scopes: ['read'],
    createdAt: '2026-08-29T00:00:00.000Z',
    createdBy: 'user:scott',
    parentKeyId: null,
    lastUsedAt: null,
    revokedAt: null,
  };

  test('never expires a key with no expiry', () => {
    expect(apiKey.isApiKeyExpired({ ...base, expiresAt: null })).toBe(false);
  });

  test('expires exactly at the boundary, not a millisecond later', () => {
    const record = { ...base, expiresAt: '2026-09-01T00:00:00.000Z' };
    expect(apiKey.isApiKeyExpired(record, new Date('2026-08-31T23:59:59.999Z'))).toBe(false);
    expect(apiKey.isApiKeyExpired(record, new Date('2026-09-01T00:00:00.000Z'))).toBe(true);
  });

  test('treats an unparseable expiry as expired', () => {
    expect(apiKey.isApiKeyExpired({ ...base, expiresAt: 'corrupt' })).toBe(true);
  });

  test('uses the current time when none is supplied', () => {
    expect(apiKey.isApiKeyExpired({ ...base, expiresAt: '2020-01-01T00:00:00.000Z' })).toBe(true);
  });
});

describe('listApiKeys', () => {
  test('returns every key, active and revoked', () => {
    const first = createUserKey({ name: 'one' });
    const second = createUserKey({ name: 'two' });
    apiKey.revokeApiKey(second.record.keyId, { revokedBy: 'user:scott' });

    const listed = apiKey.listApiKeys();
    expect(listed.map((record) => record.name).sort()).toEqual(['one', 'two']);
    expect(listed.find((record) => record.keyId === first.record.keyId)?.revokedAt).toBeNull();
    expect(listed.find((record) => record.keyId === second.record.keyId)?.revokedAt).not.toBeNull();
  });

  test('returns scopes for every key, in insertion order', () => {
    createUserKey({ name: 'multi', scopes: ['read', 'write', 'admin'] });

    expect(apiKey.listApiKeys()[0].scopes).toEqual(['read', 'write', 'admin']);
  });

  test('returns an empty scopes array for a key with no api_key_scope rows', () => {
    // createApiKey always writes at least one scope row, so the only way a
    // real key ends up with none is the first-start importer carrying over a
    // legacy record whose scopes array was empty or missing: it still
    // inserts the api_keys row, it just has nothing to insert into
    // api_key_scope. Reproduce that shape directly rather than through
    // createApiKey, which rejects an empty scopes array.
    db.prepare(
      `INSERT INTO api_keys (key_id, schema_version, name, secret_hash, created_at, created_by)
       VALUES (?, 1, ?, ?, ?, ?)`,
    ).run('scopeless', 'imported-key', 'hash', new Date().toISOString(), 'user:unknown');

    expect(apiKey.listApiKeys().find((record) => record.keyId === 'scopeless')?.scopes).toEqual([]);
  });
});

describe('cascade revocation', () => {
  function mintChild(parentKeyId: string, name: string) {
    return apiKey.createApiKey({
      name,
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: parentKeyId },
    });
  }

  test('revoking a parent revokes a three-deep descendant chain in one call', () => {
    const root = createUserKey({ name: 'root', scopes: ['api-keys:manage'] });
    const child = mintChild(root.record.keyId, 'child');
    const grandchild = mintChild(child.record.keyId, 'grandchild');
    const greatGrandchild = mintChild(grandchild.record.keyId, 'great-grandchild');

    const result = apiKey.revokeApiKey(root.record.keyId, { revokedBy: 'user:scott' });

    expect(result?.keyId).toBe(root.record.keyId);
    expect(result?.revokedKeyIds).toEqual([
      root.record.keyId,
      child.record.keyId,
      grandchild.record.keyId,
      greatGrandchild.record.keyId,
    ]);
    for (const created of [root, child, grandchild, greatGrandchild]) {
      expect(apiKey.findApiKeyById(created.record.keyId)?.revokedAt).not.toBeNull();
      expect(apiKey.findApiKeyById(created.record.keyId)?.revokedBy).toBe('user:scott');
    }
  });

  test('revoking a parent with siblings at every level walks in most-recently-inserted-first order', () => {
    // Pins the order the previous LokiJS binary-index lookup on parentKeyId
    // happened to return for a tie: most-recently-inserted sibling first at
    // each level. A future change to this ordering must be a deliberate one.
    const root = createUserKey({ name: 'root' });
    const a = mintChild(root.record.keyId, 'a');
    const b = mintChild(root.record.keyId, 'b');
    const a1 = mintChild(a.record.keyId, 'a1');
    const a2 = mintChild(a.record.keyId, 'a2');
    const b1 = mintChild(b.record.keyId, 'b1');

    const result = apiKey.revokeApiKey(root.record.keyId, { revokedBy: 'user:scott' });

    expect(result?.revokedKeyIds).toEqual([
      root.record.keyId,
      b.record.keyId,
      a.record.keyId,
      b1.record.keyId,
      a2.record.keyId,
      a1.record.keyId,
    ]);
  });

  test('a session-minted sibling is never cascaded', () => {
    const root = createUserKey({ name: 'root', scopes: ['api-keys:manage'] });
    mintChild(root.record.keyId, 'child');
    const sibling = createUserKey({ name: 'sibling' });

    apiKey.revokeApiKey(root.record.keyId, { revokedBy: 'user:scott' });

    expect(apiKey.findApiKeyById(sibling.record.keyId)?.parentKeyId).toBeNull();
    expect(apiKey.findApiKeyById(sibling.record.keyId)?.revokedAt).toBeNull();
  });

  test('leaves an already-revoked descendant with its original revocation', () => {
    const root = createUserKey({ name: 'root', scopes: ['api-keys:manage'] });
    const child = mintChild(root.record.keyId, 'child');
    apiKey.revokeApiKey(child.record.keyId, {
      revokedBy: 'user:first',
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    const result = apiKey.revokeApiKey(root.record.keyId, {
      revokedBy: 'user:second',
      now: new Date('2026-08-29T00:00:00.000Z'),
    });

    expect(result?.revokedKeyIds).toEqual([root.record.keyId]);
    const revokedChild = apiKey.findApiKeyById(child.record.keyId);
    expect(revokedChild?.revokedAt).toBe('2026-08-01T00:00:00.000Z');
    expect(revokedChild?.revokedBy).toBe('user:first');
  });

  test('terminates on a corrupted parent cycle instead of looping forever', () => {
    const first = createUserKey({ name: 'first' });
    const second = createUserKey({ name: 'second' });

    db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE key_id = ?').run(
      second.record.keyId,
      first.record.keyId,
    );
    db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE key_id = ?').run(
      first.record.keyId,
      second.record.keyId,
    );

    const result = apiKey.revokeApiKey(first.record.keyId, { revokedBy: 'user:scott' });

    expect(result?.revokedKeyIds.sort()).toEqual([first.record.keyId, second.record.keyId].sort());
  });

  test('returns null for an unknown key id and before the store is initialized', async () => {
    expect(apiKey.revokeApiKey('ffffffffffff', { revokedBy: 'user:scott' })).toBeNull();

    const uninitialized = await loadUninitializedModule();
    expect(uninitialized.revokeApiKey('ffffffffffff', { revokedBy: 'user:scott' })).toBeNull();
  });
});

describe('pending revocation audits', () => {
  test('a revocation records what its audit row needs in the same write', () => {
    const root = createUserKey({ name: 'root' });
    const child = apiKey.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });
    const now = new Date('2026-12-14T10:00:00.000Z');

    const result = apiKey.revokeApiKey(root.record.keyId, { revokedBy: 'user:scott', now });

    expect(apiKey.listPendingRevocationAudits()).toEqual([
      {
        id: result?.pendingAuditId,
        keyId: root.record.keyId,
        revokedBy: 'user:scott',
        revokedKeyIds: [root.record.keyId, child.record.keyId],
        revokedAt: now.toISOString(),
      },
    ]);
  });

  test('an unknown key records nothing', () => {
    apiKey.revokeApiKey('ffffffffffff', { revokedBy: 'user:scott' });

    expect(apiKey.listPendingRevocationAudits()).toEqual([]);
  });

  test('clearing one leaves the others, oldest first', () => {
    const first = createUserKey({ name: 'first' });
    const second = createUserKey({ name: 'second' });
    const third = createUserKey({ name: 'third' });
    const firstResult = apiKey.revokeApiKey(first.record.keyId, { revokedBy: 'user:a' });
    apiKey.revokeApiKey(second.record.keyId, { revokedBy: 'user:b' });
    apiKey.revokeApiKey(third.record.keyId, { revokedBy: 'user:c' });

    apiKey.clearPendingRevocationAudit(firstResult?.pendingAuditId as number);

    expect(apiKey.listPendingRevocationAudits().map((audit) => audit.keyId)).toEqual([
      second.record.keyId,
      third.record.keyId,
    ]);
    // Clearing an id that is already gone is not an error.
    expect(() =>
      apiKey.clearPendingRevocationAudit(firstResult?.pendingAuditId as number),
    ).not.toThrow();
  });

  test('a stored key id list that is not a list of strings reads as empty', () => {
    const created = createUserKey();
    apiKey.revokeApiKey(created.record.keyId, { revokedBy: 'user:scott' });

    for (const corrupt of ['not json', '{"a":1}', '[1,2]', '["key-a",2]']) {
      db.prepare('UPDATE api_key_revocation_audit SET revoked_key_ids = ?').run(corrupt);
      expect(apiKey.listPendingRevocationAudits()[0].revokedKeyIds).toEqual([]);
    }
  });

  test('survive pruning of the revoked key row', () => {
    const created = createUserKey();
    apiKey.revokeApiKey(created.record.keyId, {
      revokedBy: 'user:scott',
      now: new Date('2020-01-01T00:00:00.000Z'),
    });

    expect(apiKey.pruneRevokedApiKeys()).toBe(1);

    expect(apiKey.listPendingRevocationAudits()).toHaveLength(1);
  });

  test('are empty and clearing is a no-op before the store is initialized', async () => {
    const uninitialized = await loadUninitializedModule();

    expect(uninitialized.listPendingRevocationAudits()).toEqual([]);
    expect(() => uninitialized.clearPendingRevocationAudit(1)).not.toThrow();
  });
});

describe('lastUsedAt throttle', () => {
  test('100 requests in 10 seconds produce exactly one store mutation', () => {
    const created = createUserKey();
    const updateSpy = vi.spyOn(
      db.prepare('UPDATE api_keys SET last_used_at = ? WHERE key_id = ?'),
      'run',
    );
    const start = Date.parse('2026-08-29T12:00:00.000Z');

    let writes = 0;
    for (let index = 0; index < 100; index += 1) {
      const at = new Date(start + index * 100);
      writes += apiKey.recordApiKeyUsage(created.record.keyId, at) ? 1 : 0;
    }

    expect(writes).toBe(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    // The buffered value is still what a reader sees.
    expect(apiKey.findApiKeyById(created.record.keyId)?.lastUsedAt).toBe(
      new Date(start + 99 * 100).toISOString(),
    );
    // ...while the store still holds the throttled write.
    expect(rawRow(created.record.keyId)?.last_used_at).toBe(new Date(start).toISOString());
  });

  test('writes again once the throttle window has passed', () => {
    const created = createUserKey();
    const start = Date.parse('2026-08-29T12:00:00.000Z');

    expect(apiKey.recordApiKeyUsage(created.record.keyId, new Date(start))).toBe(true);
    expect(
      apiKey.recordApiKeyUsage(
        created.record.keyId,
        new Date(start + apiKey.API_KEY_LAST_USED_THROTTLE_MS - 1),
      ),
    ).toBe(false);
    expect(
      apiKey.recordApiKeyUsage(
        created.record.keyId,
        new Date(start + apiKey.API_KEY_LAST_USED_THROTTLE_MS),
      ),
    ).toBe(true);
  });

  test('keeps a bucket per key', () => {
    const first = createUserKey({ name: 'one' });
    const second = createUserKey({ name: 'two' });
    const at = new Date('2026-08-29T12:00:00.000Z');

    expect(apiKey.recordApiKeyUsage(first.record.keyId, at)).toBe(true);
    expect(apiKey.recordApiKeyUsage(second.record.keyId, at)).toBe(true);
  });

  test('does nothing for an unknown key or before the store is initialized', async () => {
    expect(apiKey.recordApiKeyUsage('ffffffffffff')).toBe(false);
    expect(apiKey.recordApiKeyUsage(createUserKey().record.keyId)).toBe(true);

    const uninitialized = await loadUninitializedModule();
    expect(uninitialized.recordApiKeyUsage('ffffffffffff')).toBe(false);
    expect(uninitialized.flushApiKeyUsage()).toBe(0);
  });

  test('flushes buffered timestamps so the last minute of usage survives a restart', () => {
    const created = createUserKey();
    const start = Date.parse('2026-08-29T12:00:00.000Z');
    apiKey.recordApiKeyUsage(created.record.keyId, new Date(start));
    apiKey.recordApiKeyUsage(created.record.keyId, new Date(start + 5_000));

    expect(apiKey.flushApiKeyUsage(new Date(start + 6_000))).toBe(1);
    expect(rawRow(created.record.keyId)?.last_used_at).toBe(new Date(start + 5_000).toISOString());
    // Nothing pending any more.
    expect(apiKey.flushApiKeyUsage(new Date(start + 7_000))).toBe(0);
  });

  test('periodically flushes buffered timestamps at the throttle boundary', () => {
    vi.useFakeTimers();
    let localDb: Database | undefined;
    try {
      localDb = createMigratedMemoryDatabase();
      apiKey.createCollections(localDb);
      const created = createUserKey();
      const start = Date.parse('2026-08-29T12:00:00.000Z');
      vi.setSystemTime(start);
      const updateSpy = vi.spyOn(
        localDb.prepare('UPDATE api_keys SET last_used_at = ? WHERE key_id = ?'),
        'run',
      );

      apiKey.recordApiKeyUsage(created.record.keyId, new Date(start));
      apiKey.recordApiKeyUsage(created.record.keyId, new Date(start + 5_000));

      expect(updateSpy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(apiKey.API_KEY_LAST_USED_THROTTLE_MS);

      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(
        localDb
          .prepare('SELECT last_used_at FROM api_keys WHERE key_id = ?')
          .get(created.record.keyId)?.last_used_at,
      ).toBe(new Date(start + 5_000).toISOString());
    } finally {
      vi.useRealTimers();
      localDb?.close();
    }
  });

  test('drops a buffered timestamp whose key has gone', () => {
    const created = createUserKey();
    const start = Date.parse('2026-08-29T12:00:00.000Z');
    apiKey.recordApiKeyUsage(created.record.keyId, new Date(start));
    apiKey.recordApiKeyUsage(created.record.keyId, new Date(start + 5_000));

    db.prepare('DELETE FROM api_keys WHERE key_id = ?').run(created.record.keyId);

    expect(apiKey.flushApiKeyUsage(new Date(start + 6_000))).toBe(0);
  });
});

describe('retention', () => {
  function revokedAt(name: string, revokedIso: string) {
    const created = createUserKey({ name });
    db.prepare('UPDATE api_keys SET revoked_at = ?, revoked_by = ? WHERE key_id = ?').run(
      revokedIso,
      'user:scott',
      created.record.keyId,
    );
    return created.record.keyId;
  }

  test('prunes revoked rows past 90 days and keeps everything else', () => {
    const now = new Date('2026-08-29T00:00:00.000Z');
    const stale = revokedAt('stale', '2026-01-01T00:00:00.000Z');
    const recent = revokedAt('recent', '2026-08-01T00:00:00.000Z');
    const corrupt = revokedAt('corrupt', 'not-a-date');
    const active = createUserKey({ name: 'active' }).record.keyId;

    expect(apiKey.pruneRevokedApiKeys({ now })).toBe(1);
    expect(apiKey.findApiKeyById(stale)).toBeNull();
    expect(apiKey.findApiKeyById(recent)).not.toBeNull();
    expect(apiKey.findApiKeyById(corrupt)).not.toBeNull();
    expect(apiKey.findApiKeyById(active)).not.toBeNull();
  });

  test('deletes scopes along with a pruned key', () => {
    const now = new Date('2026-08-29T00:00:00.000Z');
    const created = createUserKey({ name: 'stale', scopes: ['read', 'write'] });
    db.prepare('UPDATE api_keys SET revoked_at = ?, revoked_by = ? WHERE key_id = ?').run(
      '2026-01-01T00:00:00.000Z',
      'user:scott',
      created.record.keyId,
    );

    expect(apiKey.pruneRevokedApiKeys({ now })).toBe(1);
    expect(rawScopes(created.record.keyId)).toEqual([]);
  });

  test('honours an explicit retention window', () => {
    const now = new Date('2026-08-29T00:00:00.000Z');
    const recent = revokedAt('recent', '2026-08-01T00:00:00.000Z');

    expect(apiKey.pruneRevokedApiKeys({ retentionDays: 7, now })).toBe(1);
    expect(apiKey.findApiKeyById(recent)).toBeNull();
  });

  test('clears the usage buffer for a pruned key', () => {
    const now = new Date('2026-08-29T00:00:00.000Z');
    const stale = revokedAt('stale', '2026-01-01T00:00:00.000Z');
    apiKey.recordApiKeyUsage(stale, now);

    apiKey.pruneRevokedApiKeys({ now });
    expect(apiKey.flushApiKeyUsage(now)).toBe(0);
  });

  test('prunes on the insert counter as well as on demand', () => {
    const now = new Date('2026-08-29T00:00:00.000Z');
    const stale = revokedAt('stale', '2026-01-01T00:00:00.000Z');

    for (let index = 0; index < 99; index += 1) {
      createUserKey({ name: `filler-${index}`, now });
    }

    expect(apiKey.findApiKeyById(stale)).toBeNull();
  });

  test('prunes on the periodic timer', () => {
    vi.useFakeTimers();
    let localDb: Database | undefined;
    try {
      localDb = createMigratedMemoryDatabase();
      apiKey.createCollections(localDb);
      const created = createUserKey({ name: 'stale' });
      localDb
        .prepare('UPDATE api_keys SET revoked_at = ? WHERE key_id = ?')
        .run('2020-01-01T00:00:00.000Z', created.record.keyId);

      vi.advanceTimersByTime(60 * 60 * 1000);

      expect(apiKey.findApiKeyById(created.record.keyId)).toBeNull();
    } finally {
      vi.useRealTimers();
      localDb?.close();
    }
  });

  test('tolerates a timer handle without unref support', () => {
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue(0 as unknown as NodeJS.Timeout);
    let localDb: Database | undefined;

    try {
      localDb = createMigratedMemoryDatabase();
      expect(() => apiKey.createCollections(localDb as Database)).not.toThrow();
      expect(setIntervalSpy).toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
      localDb?.close();
    }
  });

  test('returns zero before the store is initialized', async () => {
    const uninitialized = await loadUninitializedModule();
    expect(uninitialized.pruneRevokedApiKeys()).toBe(0);
  });
});

describe('collection wiring', () => {
  test('reuses the same table across a reload', () => {
    createUserKey({ name: 'survivor' });
    apiKey.createCollections(db);

    expect(apiKey.listApiKeys().map((record) => record.name)).toEqual(['survivor']);
  });

  test('logs creation without ever logging the credential', () => {
    const created = createUserKey();
    const secret = apiKey.parseApiKey(created.apiKey)?.secret ?? '';

    expect(mockLogInfo).toHaveBeenCalledWith(
      expect.objectContaining({ keyId: created.record.keyId, name: 'ci' }),
      'Created API key',
    );
    expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain(secret);
  });
});

describe('restrictions', () => {
  function rawRestrictions(keyId: string): { kind: string; value: string }[] {
    return db
      .prepare('SELECT kind, value FROM api_key_restriction WHERE key_id = ? ORDER BY rowid')
      .all(keyId)
      .map((row) => ({ kind: String(row.kind), value: String(row.value) }));
  }

  test('round trips every dimension, in order, through create, find, list and verify', () => {
    const created = createUserKey({
      restrictions: {
        agents: ['edge-b', 'edge-a'],
        watchers: ['local', 'prod'],
        groups: ['media'],
      },
    });
    const expected = {
      agents: ['edge-b', 'edge-a'],
      watchers: ['local', 'prod'],
      groups: ['media'],
    };

    expect(created.record.restrictions).toEqual(expected);
    expect(apiKey.findApiKeyById(created.record.keyId)?.restrictions).toEqual(expected);
    expect(apiKey.listApiKeys()[0].restrictions).toEqual(expected);
    expect(apiKey.verifyApiKey(created.apiKey)?.restrictions).toEqual(expected);
    expect(rawRestrictions(created.record.keyId)).toEqual([
      { kind: 'agent', value: 'edge-b' },
      { kind: 'agent', value: 'edge-a' },
      { kind: 'watcher', value: 'local' },
      { kind: 'watcher', value: 'prod' },
      { kind: 'group', value: 'media' },
    ]);
  });

  test('only carries the dimensions that were given', () => {
    const created = createUserKey({ restrictions: { groups: ['media'] } });

    expect(created.record.restrictions).toEqual({ groups: ['media'] });
    expect(apiKey.findApiKeyById(created.record.keyId)?.restrictions).toEqual({
      groups: ['media'],
    });
  });

  test('an unrestricted key has no restrictions property and no rows', () => {
    const created = createUserKey();

    expect('restrictions' in created.record).toBe(false);
    expect('restrictions' in (apiKey.findApiKeyById(created.record.keyId) ?? {})).toBe(false);
    expect(rawRestrictions(created.record.keyId)).toEqual([]);
  });

  test('an absent or entirely empty restrictions object means unrestricted', () => {
    const absent = createUserKey({ name: 'absent', restrictions: undefined });
    const empty = createUserKey({ name: 'empty', restrictions: {} });

    expect(absent.record.restrictions).toBeUndefined();
    expect(empty.record.restrictions).toBeUndefined();
    expect(rawRestrictions(empty.record.keyId)).toEqual([]);
  });

  test('trims and deduplicates entries, keeping first-seen order', () => {
    const created = createUserKey({
      restrictions: { agents: ['  edge-a ', 'edge-b', 'edge-a', 'edge-b '] },
    });

    expect(created.record.restrictions).toEqual({ agents: ['edge-a', 'edge-b'] });
    expect(rawRestrictions(created.record.keyId).map((row) => row.value)).toEqual([
      'edge-a',
      'edge-b',
    ]);
  });

  test('hands back copies rather than the stored arrays', () => {
    const created = createUserKey({ restrictions: { agents: ['edge-a'] } });
    created.record.restrictions?.agents?.push('tampered');
    const found = apiKey.findApiKeyById(created.record.keyId);
    found?.restrictions?.agents?.push('tampered');

    expect(apiKey.findApiKeyById(created.record.keyId)?.restrictions).toEqual({
      agents: ['edge-a'],
    });
  });

  test('lists restrictions per key without mixing them up', () => {
    const first = createUserKey({ name: 'first', restrictions: { agents: ['edge-a'] } });
    const second = createUserKey({ name: 'second', restrictions: { groups: ['media'] } });
    const third = createUserKey({ name: 'third' });

    const listed = apiKey.listApiKeys();
    expect(listed.find((r) => r.keyId === first.record.keyId)?.restrictions).toEqual({
      agents: ['edge-a'],
    });
    expect(listed.find((r) => r.keyId === second.record.keyId)?.restrictions).toEqual({
      groups: ['media'],
    });
    expect(listed.find((r) => r.keyId === third.record.keyId)?.restrictions).toBeUndefined();
  });

  test('accepts the largest entry and the largest list', () => {
    const longest = 'a'.repeat(apiKey.API_KEY_RESTRICTION_MAX_LENGTH);
    const many = Array.from(
      { length: apiKey.API_KEY_RESTRICTION_MAX_ENTRIES },
      (_, index) => `agent-${index}`,
    );

    expect(createUserKey({ restrictions: { agents: [longest] } }).record.restrictions).toEqual({
      agents: [longest],
    });
    expect(
      createUserKey({ name: 'many', restrictions: { agents: many } }).record.restrictions?.agents,
    ).toHaveLength(apiKey.API_KEY_RESTRICTION_MAX_ENTRIES);
  });

  describe('validation', () => {
    const create = (restrictions: unknown) => () =>
      createUserKey({ restrictions: restrictions as apiKey.ApiKeyRestrictions });

    test('rejects a dimension that is present but empty', () => {
      expect(create({ agents: [] })).toThrow(apiKey.ApiKeyValidationError);
      expect(create({ agents: [] })).toThrow(/agents must not be empty/);
      expect(create({ agents: ['edge-a'], groups: [] })).toThrow(/groups must not be empty/);
    });

    test('rejects a dimension that is not an array', () => {
      expect(create({ watchers: 'local' })).toThrow(/watchers must be an array/);
    });

    test('rejects restrictions that are not an object', () => {
      expect(create('agents')).toThrow(/restrictions must be an object/);
      expect(create(['edge-a'])).toThrow(/restrictions must be an object/);
      expect(create(null)).toThrow(/restrictions must be an object/);
    });

    test('rejects a dimension it does not know, so a typo cannot silently widen a key', () => {
      expect(create({ agent: ['edge-a'] })).toThrow(/Unknown API key restriction\(s\): agent/);
      expect(create({ agent: ['edge-a'], group: ['web'] })).toThrow(
        'Unknown API key restriction(s): agent, group',
      );
    });

    test('rejects an entry that is not a string or is blank', () => {
      expect(create({ agents: [7] })).toThrow(/entries must be non-empty strings/);
      expect(create({ agents: ['edge-a', '   '] })).toThrow(/entries must be non-empty strings/);
      expect(create({ agents: [''] })).toThrow(/entries must be non-empty strings/);
    });

    test('rejects an entry over the length limit', () => {
      const tooLong = 'a'.repeat(apiKey.API_KEY_RESTRICTION_MAX_LENGTH + 1);
      expect(create({ groups: [tooLong] })).toThrow(/at most 128 characters/);
    });

    test('rejects more entries than the limit, counted after deduplication', () => {
      const tooMany = Array.from(
        { length: apiKey.API_KEY_RESTRICTION_MAX_ENTRIES + 1 },
        (_, index) => `agent-${index}`,
      );
      expect(create({ agents: tooMany })).toThrow(/at most 64 entries/);
      const atLimit = tooMany.slice(0, apiKey.API_KEY_RESTRICTION_MAX_ENTRIES);
      expect(() =>
        createUserKey({ restrictions: { agents: [...atLimit, ...atLimit] } }),
      ).not.toThrow();
    });

    test('stores nothing for a key that failed validation', () => {
      expect(create({ agents: [] })).toThrow();
      expect(apiKey.listApiKeys()).toEqual([]);
    });
  });

  test('the exported normalizer applies the same rules and is idempotent', () => {
    expect(apiKey.normalizeApiKeyRestrictions(undefined)).toBeUndefined();
    expect(apiKey.normalizeApiKeyRestrictions({})).toBeUndefined();
    const once = apiKey.normalizeApiKeyRestrictions({ agents: [' a ', 'a'] });
    expect(once).toEqual({ agents: ['a'] });
    expect(apiKey.normalizeApiKeyRestrictions(once)).toEqual(once);
    expect(() => apiKey.normalizeApiKeyRestrictions({ agents: [] })).toThrow(
      apiKey.ApiKeyValidationError,
    );
  });

  test('deletes restrictions along with a pruned key', () => {
    const now = new Date('2026-08-29T00:00:00.000Z');
    const created = createUserKey({
      name: 'stale',
      restrictions: { agents: ['edge-a'], groups: ['media'] },
    });
    db.prepare('UPDATE api_keys SET revoked_at = ?, revoked_by = ? WHERE key_id = ?').run(
      '2026-01-01T00:00:00.000Z',
      'user:scott',
      created.record.keyId,
    );

    expect(apiKey.pruneRevokedApiKeys({ now })).toBe(1);
    expect(rawRestrictions(created.record.keyId)).toEqual([]);
  });

  test('keeps restrictions on a revoked key until it is pruned', () => {
    const created = createUserKey({ restrictions: { agents: ['edge-a'] } });
    apiKey.revokeApiKey(created.record.keyId, { revokedBy: 'user:scott' });

    expect(apiKey.findApiKeyById(created.record.keyId)?.restrictions).toEqual({
      agents: ['edge-a'],
    });
  });
});
