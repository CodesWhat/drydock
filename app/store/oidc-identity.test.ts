import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import { StoreConstraintError } from './db/driver.js';
import * as oidcIdentity from './oidc-identity.js';
import * as uiPreferences from './ui-preferences.js';

const { logMock } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('../log/index.js', () => ({
  default: { child: () => logMock },
}));

const ISSUER = 'https://idp.example.com';
const OTHER_ISSUER = 'https://other-idp.example.com';

let db: Database;

function seedPreferences(key: string, theme: string): void {
  db.prepare(
    `INSERT INTO ui_preferences (username, schema_version, preferences, updated_at, revision)
     VALUES (?, 11, ?, '2026-07-11T12:00:00.000Z', 2)`,
  ).run(key, JSON.stringify({ theme }));
}

function preferenceKeys(): string[] {
  return db
    .prepare('SELECT username FROM ui_preferences ORDER BY username')
    .all()
    .map((row) => String(row.username));
}

function link(subject: string, username: string, issuer = ISSUER, now?: Date) {
  const identity = oidcIdentity.linkOidcIdentity({ issuer, subject, username, now });
  if (!identity) {
    throw new Error('store not initialized');
  }
  return identity;
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  oidcIdentity.createCollections(db);
  uiPreferences.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('before the store is wired', () => {
  test('linking and lookups find nothing and resolve to the plain username', async () => {
    vi.resetModules();
    const unwired = await import('./oidc-identity.js');
    expect(
      unwired.linkOidcIdentity({ issuer: ISSUER, subject: 's', username: 'a' }),
    ).toBeUndefined();
    expect(unwired.findOidcIdentityByUsername('a')).toBeUndefined();
    expect(unwired.resolveOidcPreferencesKey('a')).toBe('a');
  });
});

describe('first login', () => {
  test('creates an identity for an unknown subject with no legacy row', () => {
    const identity = link('sub-a', 'alice@example.com', ISSUER, new Date('2026-12-01T00:00:00Z'));

    expect(identity).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      issuer: ISSUER,
      subject: 'sub-a',
      username: 'alice@example.com',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(preferenceKeys()).toEqual([]);
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  test('links an unclaimed legacy preferences row, so the user inherits it', () => {
    seedPreferences('alice@example.com', 'dark');
    seedPreferences('bob@example.com', 'light');

    const identity = link('sub-a', 'alice@example.com');

    const key = oidcIdentity.preferencesKeyFor(identity);
    expect(key).toBe(`oidc:${identity.id}`);
    // Alice's row moved to her identity key; Bob's legacy row is untouched.
    expect(preferenceKeys()).toEqual([key, 'bob@example.com'].sort());
    expect(uiPreferences.getPreferences(key)).toMatchObject({
      preferences: { theme: 'dark' },
      revision: 2,
    });
    expect(uiPreferences.getPreferences('alice@example.com')).toBeNull();
    expect(oidcIdentity.resolveOidcPreferencesKey('alice@example.com')).toBe(key);
  });

  test('does not touch the issuer-less legacy row of a different name', () => {
    seedPreferences('carol', 'dark');

    const identity = link('sub-a', 'alice@example.com');

    expect(preferenceKeys()).toEqual(['carol']);
    expect(oidcIdentity.resolveOidcPreferencesKey('alice@example.com')).toBe(`oidc:${identity.id}`);
  });
});

describe('a returning subject', () => {
  test('resolves to the same identity and writes nothing when nothing changed', () => {
    const first = link('sub-a', 'alice@example.com', ISSUER, new Date('2026-12-01T00:00:00Z'));
    const second = link('sub-a', 'alice@example.com', ISSUER, new Date('2026-12-02T00:00:00Z'));

    expect(second).toEqual(first);
    expect(db.prepare('SELECT COUNT(*) AS n FROM oidc_identities').get()).toEqual({ n: 1 });
  });

  test('keeps its preferences when the username changes', () => {
    seedPreferences('alice@example.com', 'dark');
    const first = link('sub-a', 'alice@example.com');
    const key = oidcIdentity.preferencesKeyFor(first);

    const renamed = link(
      'sub-a',
      'alice@new.example.com',
      ISSUER,
      new Date('2026-12-03T00:00:00Z'),
    );

    expect(renamed.id).toBe(first.id);
    expect(renamed.username).toBe('alice@new.example.com');
    expect(renamed.updatedAt).toBe('2026-12-03T00:00:00.000Z');
    expect(oidcIdentity.resolveOidcPreferencesKey('alice@new.example.com')).toBe(key);
    expect(oidcIdentity.findOidcIdentityByUsername('alice@example.com')).toBeUndefined();
    expect(uiPreferences.getPreferences(key)?.preferences).toEqual({ theme: 'dark' });
    expect(preferenceKeys()).toEqual([key]);
  });

  test('does not inherit a legacy row for its new name, because it is already linked', () => {
    const first = link('sub-a', 'alice@example.com');
    seedPreferences('alice2@example.com', 'light');

    link('sub-a', 'alice2@example.com');

    expect(preferenceKeys()).toEqual(['alice2@example.com']);
    expect(oidcIdentity.resolveOidcPreferencesKey('alice2@example.com')).toBe(
      oidcIdentity.preferencesKeyFor(first),
    );
  });
});

describe('a username reused by a different subject', () => {
  test('does not inherit the old preferences and gets a fresh identity', () => {
    seedPreferences('alice@example.com', 'dark');
    const original = link('sub-a', 'alice@example.com');
    const originalKey = oidcIdentity.preferencesKeyFor(original);

    const newcomer = link('sub-b', 'alice@example.com');

    const newcomerKey = oidcIdentity.preferencesKeyFor(newcomer);
    expect(newcomer.id).not.toBe(original.id);
    expect(newcomerKey).not.toBe(originalKey);
    expect(uiPreferences.getPreferences(newcomerKey)).toBeNull();
    expect(uiPreferences.getPreferences(originalKey)?.preferences).toEqual({ theme: 'dark' });
    // The name now resolves to the new holder; the old subject keeps its identity row.
    expect(oidcIdentity.resolveOidcPreferencesKey('alice@example.com')).toBe(newcomerKey);
    expect(
      db.prepare('SELECT username FROM oidc_identities WHERE id = ?').get(original.id),
    ).toEqual({ username: null });
    expect(logMock.warn).toHaveBeenCalledTimes(1);
    expect(logMock.warn).toHaveBeenCalledWith(
      { issuer: ISSUER, heldBy: [original.id] },
      expect.stringContaining('already linked to a different subject'),
    );
  });

  test('does not hand a legacy row written after the first holder linked to the newcomer', () => {
    const original = link('sub-a', 'alice@example.com');
    seedPreferences('alice@example.com', 'light');

    const newcomer = link('sub-b', 'alice@example.com');

    expect(newcomer.id).not.toBe(original.id);
    expect(preferenceKeys()).toEqual(['alice@example.com']);
  });

  test('the old subject gets its name back on its next login and keeps its settings', () => {
    seedPreferences('alice@example.com', 'dark');
    const original = link('sub-a', 'alice@example.com');
    link('sub-b', 'alice@example.com');

    const back = link('sub-a', 'alice@old.example.com');

    expect(back.id).toBe(original.id);
    expect(oidcIdentity.resolveOidcPreferencesKey('alice@old.example.com')).toBe(
      oidcIdentity.preferencesKeyFor(original),
    );
    expect(logMock.warn).toHaveBeenCalledTimes(1);
  });

  test('a rename onto a name another subject holds takes it and releases the other copy', () => {
    const alice = link('sub-a', 'alice@example.com');
    const bob = link('sub-b', 'bob@example.com');

    link('sub-b', 'alice@example.com');

    expect(oidcIdentity.resolveOidcPreferencesKey('alice@example.com')).toBe(
      oidcIdentity.preferencesKeyFor(bob),
    );
    expect(db.prepare('SELECT username FROM oidc_identities WHERE id = ?').get(alice.id)).toEqual({
      username: null,
    });
    expect(logMock.warn).toHaveBeenCalledTimes(1);
  });

  test('the same name at another issuer is another identity and neither is released', () => {
    seedPreferences('alice@example.com', 'dark');
    const first = link('sub-a', 'alice@example.com', ISSUER, new Date('2026-12-01T00:00:00Z'));

    const second = link(
      'sub-a',
      'alice@example.com',
      OTHER_ISSUER,
      new Date('2026-12-02T00:00:00Z'),
    );

    expect(second.id).not.toBe(first.id);
    expect(preferenceKeys()).toEqual([oidcIdentity.preferencesKeyFor(first)]);
    expect(
      db
        .prepare('SELECT COUNT(*) AS n FROM oidc_identities WHERE username = ?')
        .get('alice@example.com'),
    ).toEqual({ n: 2 });
    // The most recently updated holder wins a lookup by name.
    expect(oidcIdentity.findOidcIdentityByUsername('alice@example.com')?.id).toBe(second.id);
    expect(logMock.warn).toHaveBeenCalledTimes(1);
  });
});

describe('API keys minted before the name was linked', () => {
  function seedKey(keyId: string, createdBy: string, parentKeyId: string | null = null): void {
    db.prepare(
      `INSERT INTO api_keys (key_id, schema_version, name, secret_hash, created_at, created_by, parent_key_id)
       VALUES (?, 1, 'k', 'h', 't', ?, ?)`,
    ).run(keyId, createdBy, parentKeyId);
  }

  function owners(): Record<string, unknown>[] {
    return db
      .prepare('SELECT key_id, created_by, created_by_name FROM api_keys ORDER BY key_id')
      .all();
  }

  test('move to the identity on the first login, the way preferences do', () => {
    seedKey('aaaaaaaaaaaa', 'user:alice@example.com');
    seedKey('bbbbbbbbbbbb', 'api-key:aaaaaaaaaaaa', 'aaaaaaaaaaaa');
    seedKey('cccccccccccc', 'user:carol');

    const identity = link('sub-a', 'alice@example.com');

    expect(owners()).toEqual([
      {
        key_id: 'aaaaaaaaaaaa',
        created_by: `user:oidc:${identity.id}`,
        created_by_name: 'alice@example.com',
      },
      { key_id: 'bbbbbbbbbbbb', created_by: 'api-key:aaaaaaaaaaaa', created_by_name: null },
      { key_id: 'cccccccccccc', created_by: 'user:carol', created_by_name: null },
    ]);
    expect(logMock.info).toHaveBeenCalledWith(
      { id: identity.id, issuer: ISSUER, keys: 1 },
      'OIDC identity linked legacy API keys',
    );
  });

  test('stay with the identity through a rename, and a later subject on the name gets none', () => {
    seedKey('aaaaaaaaaaaa', 'user:alice@example.com');
    const original = link('sub-a', 'alice@example.com');
    link('sub-a', 'alice@new.example.com');

    const newcomer = link('sub-b', 'alice@example.com');

    expect(newcomer.id).not.toBe(original.id);
    expect(owners()).toEqual([
      {
        key_id: 'aaaaaaaaaaaa',
        created_by: `user:oidc:${original.id}`,
        created_by_name: 'alice@example.com',
      },
    ]);
  });

  test('are not inherited when another subject already holds the name', () => {
    link('sub-a', 'alice@example.com');
    seedKey('aaaaaaaaaaaa', 'user:alice@example.com');

    link('sub-b', 'alice@example.com');

    expect(owners()).toEqual([
      { key_id: 'aaaaaaaaaaaa', created_by: 'user:alice@example.com', created_by_name: null },
    ]);
  });

  test('are not taken from a local user who holds the same name', () => {
    db.prepare(
      `INSERT INTO users (id, username, username_key, password_hash, role, disabled, created_at, updated_at)
       VALUES ('u1', 'Alice@Example.com', 'alice@example.com', 'hash', 'viewer', 0, 't', 't')`,
    ).run();
    seedKey('aaaaaaaaaaaa', 'user:Alice@Example.com');
    seedKey('bbbbbbbbbbbb', 'user:alice@example.com');

    link('sub-a', 'alice@example.com');

    expect(owners()).toEqual([
      { key_id: 'aaaaaaaaaaaa', created_by: 'user:Alice@Example.com', created_by_name: null },
      { key_id: 'bbbbbbbbbbbb', created_by: 'user:alice@example.com', created_by_name: null },
    ]);
  });
});

describe('the identity table', () => {
  test('refuses a second row for the same issuer and subject', () => {
    link('sub-a', 'alice@example.com');
    expect(() =>
      db
        .prepare(
          `INSERT INTO oidc_identities (id, issuer, subject, username, created_at, updated_at)
           VALUES ('dup', ?, 'sub-a', 'other', 't', 't')`,
        )
        .run(ISSUER),
    ).toThrow(StoreConstraintError);
  });
});

describe('local users', () => {
  test('keep their username-keyed preferences when OIDC identities link around them', () => {
    seedPreferences('local-admin', 'dark');
    link('sub-a', 'alice@example.com');
    link('sub-b', 'alice@example.com');

    expect(uiPreferences.getPreferences('local-admin')?.preferences).toEqual({ theme: 'dark' });
    expect(oidcIdentity.findOidcIdentityByUsername('local-admin')).toBeUndefined();
    expect(oidcIdentity.resolveOidcPreferencesKey('local-admin')).toBe('local-admin');
  });
});
