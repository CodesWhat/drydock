/**
 * The shared revocation path, on a real in-memory store: the cascade and the
 * role rule are the whole point, and a mocked store would only assert that the
 * code calls itself.
 */
const { mockRecordRevoked, mockCloseSseClients, mockCloseStreams, mockLogError } = vi.hoisted(
  () => ({
    mockRecordRevoked: vi.fn(),
    mockCloseSseClients: vi.fn(),
    mockCloseStreams: vi.fn(),
    mockLogError: vi.fn(),
  }),
);

vi.mock('./api-key-audit.js', () => ({ recordApiKeyRevokedAuditEvent: mockRecordRevoked }));
vi.mock('./sse.js', () => ({ closeSseClientsForRevokedApiKeys: mockCloseSseClients }));
vi.mock('./session-streams.js', () => ({ closeStreamsForRevokedApiKeys: mockCloseStreams }));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: mockLogError })),
  },
}));

import * as apiKeyStore from '../store/api-key.js';
import type { Database } from '../store/db/driver.js';
import * as oidcIdentityStore from '../store/oidc-identity.js';
import { userOwner } from '../store/oidc-subject-key.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import {
  indexKeys,
  isOwnedByUser,
  keyOwnerOf,
  revokeApiKeyCascade,
  revokeKeysBeyondRole,
  userRevoker,
} from './api-key-revocation.js';

let db: Database;

function mintFor(username: string, scopes: string[], name = `${username}-key`) {
  return apiKeyStore.createApiKey({ name, scopes, createdBy: { kind: 'user', username } });
}

function mintForIdentity(username: string, identityId: string, scopes = ['read']) {
  return apiKeyStore.createApiKey({
    name: `${username}-key`,
    scopes,
    createdBy: { kind: 'user', username, identityId },
  });
}

function mintChild(parentKeyId: string, scopes: string[], name = 'child') {
  return apiKeyStore.createApiKey({
    name,
    scopes,
    createdBy: { kind: 'api-key', keyId: parentKeyId },
  });
}

function statusOf(keyId: string): string | null {
  return apiKeyStore.findApiKeyById(keyId)?.revokedAt ?? null;
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  apiKeyStore.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('the owner spelling the ownership checks compare against', () => {
  test('is what the store writes for a local user', () => {
    expect(mintFor('olive', ['read']).record.createdBy).toBe(userOwner('olive'));
  });

  test('is what the store writes once an identity is linked, whatever the name', () => {
    expect(mintForIdentity('olive', 'id-olive').record.createdBy).toBe(
      userOwner('anything', 'id-olive'),
    );
  });
});

describe('userRevoker', () => {
  test('is user:<name> for a principal', () => {
    expect(userRevoker({ kind: 'session', username: 'olive' })).toBe('user:olive');
  });

  test('is the unknown user without a principal', () => {
    expect(userRevoker(undefined)).toBe('user:unknown');
  });
});

describe('keyOwnerOf', () => {
  test('a local principal is its username', () => {
    expect(keyOwnerOf({ kind: 'basic', username: 'olive', identity: {} as never })).toEqual({
      username: 'olive',
    });
    expect(keyOwnerOf({ kind: 'session', username: 'olive' })).toEqual({ username: 'olive' });
    expect(
      keyOwnerOf({
        kind: 'session',
        username: 'olive',
        identity: { type: 'local' } as never,
      }),
    ).toEqual({ username: 'olive' });
  });

  test('no principal is the unknown user', () => {
    expect(keyOwnerOf(undefined)).toEqual({ username: 'unknown' });
  });

  test('an OIDC bearer or session principal carries its linked identity', () => {
    expect(keyOwnerOf({ kind: 'oidc', username: 'olive', identityId: 'id-olive' })).toEqual({
      username: 'olive',
      identityId: 'id-olive',
    });
    expect(
      keyOwnerOf({
        kind: 'session',
        username: 'olive',
        identity: { type: 'oidc', identityId: 'id-olive' },
      }),
    ).toEqual({ username: 'olive', identityId: 'id-olive' });
  });

  test('a carried identity wins over whoever holds the name now', () => {
    oidcIdentityStore.createCollections(db);
    const holder = oidcIdentityStore.linkOidcIdentity({
      issuer: 'https://idp',
      subject: 'sub-new',
      username: 'olive',
    });
    expect(keyOwnerOf({ kind: 'oidc', username: 'olive', identityId: 'id-old' })).toEqual({
      username: 'olive',
      identityId: 'id-old',
    });
    expect(holder?.id).not.toBe('id-old');
  });

  test('an OIDC login that predates identities resolves the identity holding its name', () => {
    oidcIdentityStore.createCollections(db);
    const holder = oidcIdentityStore.linkOidcIdentity({
      issuer: 'https://idp',
      subject: 'sub-olive',
      username: 'olive',
    });

    expect(keyOwnerOf({ kind: 'oidc', username: 'olive' })).toEqual({
      username: 'olive',
      identityId: holder?.id,
    });
    expect(keyOwnerOf({ kind: 'session', username: 'olive', identity: { type: 'oidc' } })).toEqual({
      username: 'olive',
      identityId: holder?.id,
    });
    // A name nobody holds stays a username.
    expect(keyOwnerOf({ kind: 'oidc', username: 'pat' })).toEqual({ username: 'pat' });
  });
});

describe('keyOwnerOf for a local principal that shares an OIDC username', () => {
  test('is the username alone, never the OIDC identity', () => {
    oidcIdentityStore.createCollections(db);
    const holder = oidcIdentityStore.linkOidcIdentity({
      issuer: 'https://idp',
      subject: 'sub-olive',
      username: 'olive',
    });
    expect(oidcIdentityStore.findOidcIdentityByUsername('olive')?.id).toBe(holder?.id);

    expect(
      keyOwnerOf({ kind: 'session', username: 'olive', identity: { type: 'local' } as never }),
    ).toStrictEqual({ username: 'olive' });
    expect(keyOwnerOf({ kind: 'session', username: 'olive' })).toStrictEqual({
      username: 'olive',
    });
    expect(keyOwnerOf({ kind: 'basic', username: 'olive', identity: {} as never })).toStrictEqual({
      username: 'olive',
    });
  });
});

describe('isOwnedByUser', () => {
  test('a key the person minted is theirs, and another person is not the owner', () => {
    const key = mintFor('olive', ['read']).record;
    const byId = indexKeys(apiKeyStore.listApiKeys());

    expect(isOwnedByUser(key, byId, { username: 'olive' })).toBe(true);
    expect(isOwnedByUser(key, byId, { username: 'pat' })).toBe(false);
  });

  test('an identity-owned key is matched by identity, not by the name', () => {
    const key = mintForIdentity('olive', 'id-olive').record;
    const byId = indexKeys(apiKeyStore.listApiKeys());

    expect(isOwnedByUser(key, byId, { username: 'olive', identityId: 'id-olive' })).toBe(true);
    // A rename at the IdP: another name, the same identity.
    expect(isOwnedByUser(key, byId, { username: 'olive-renamed', identityId: 'id-olive' })).toBe(
      true,
    );
    // The name handed to another subject: same name, another identity.
    expect(isOwnedByUser(key, byId, { username: 'olive', identityId: 'id-other' })).toBe(false);
    // A local user who is called the same does not own it either.
    expect(isOwnedByUser(key, byId, { username: 'olive' })).toBe(false);
  });

  test('a local user key is not owned by an identity that shares its name', () => {
    const key = mintFor('olive', ['read']).record;
    const byId = indexKeys(apiKeyStore.listApiKeys());

    expect(isOwnedByUser(key, byId, { username: 'olive', identityId: 'id-olive' })).toBe(false);
    expect(isOwnedByUser(key, byId, { username: 'olive' })).toBe(true);
  });

  test('a descendant, however deep, belongs to the owner of the root', () => {
    const root = mintFor('olive', ['read', 'api-keys:manage']).record;
    const child = mintChild(root.keyId, ['read', 'api-keys:manage']).record;
    const grandchild = mintChild(child.keyId, ['read']).record;
    const byId = indexKeys(apiKeyStore.listApiKeys());

    expect(isOwnedByUser(grandchild, byId, { username: 'olive' })).toBe(true);
    expect(isOwnedByUser(grandchild, byId, { username: 'pat' })).toBe(false);
  });

  test('a chain whose parent is gone is not owned', () => {
    const root = mintFor('olive', ['read', 'api-keys:manage']).record;
    const child = mintChild(root.keyId, ['read']).record;
    const byId = indexKeys(apiKeyStore.listApiKeys().filter((key) => key.keyId !== root.keyId));

    expect(isOwnedByUser(child, byId, { username: 'olive' })).toBe(false);
  });

  test('a chain that loops terminates and is not owned', () => {
    const first = mintFor('olive', ['read', 'api-keys:manage']).record;
    const second = mintChild(first.keyId, ['read']).record;
    db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE key_id = ?').run(
      second.keyId,
      first.keyId,
    );
    const byId = indexKeys(apiKeyStore.listApiKeys());

    expect(isOwnedByUser(second, byId, { username: 'olive' })).toBe(false);
  });
});

describe('revokeApiKeyCascade', () => {
  test('revokes the cascade, audits it and closes every stream it had open', () => {
    const root = mintFor('olive', ['read', 'api-keys:manage']).record;
    const child = mintChild(root.keyId, ['read']).record;

    const result = revokeApiKeyCascade(root.keyId, 'user:scott');

    expect(result?.revokedKeyIds).toEqual([root.keyId, child.keyId]);
    expect(statusOf(child.keyId)).not.toBeNull();
    expect(mockRecordRevoked).toHaveBeenCalledWith(root.keyId, 'user:scott', [
      root.keyId,
      child.keyId,
    ]);
    expect(mockCloseSseClients).toHaveBeenCalledWith([root.keyId, child.keyId]);
    expect(mockCloseStreams).toHaveBeenCalledWith([root.keyId, child.keyId]);
  });

  test('an unknown key is null and touches nothing', () => {
    expect(revokeApiKeyCascade('0'.repeat(12), 'user:scott')).toBeNull();
    expect(mockRecordRevoked).not.toHaveBeenCalled();
    expect(mockCloseSseClients).not.toHaveBeenCalled();
    expect(mockCloseStreams).not.toHaveBeenCalled();
  });
});

describe('a failing audit insert', () => {
  test('revokeApiKeyCascade closes the streams, then throws the audit error', () => {
    const root = mintFor('olive', ['read']).record;
    mockRecordRevoked.mockImplementationOnce(() => {
      throw new Error('audit insert failed');
    });

    expect(() => revokeApiKeyCascade(root.keyId, 'user:scott')).toThrow('audit insert failed');

    expect(statusOf(root.keyId)).not.toBeNull();
    expect(mockCloseSseClients).toHaveBeenCalledWith([root.keyId]);
    expect(mockCloseStreams).toHaveBeenCalledWith([root.keyId]);
  });

  test.each([
    ['revokeApiKeyCascade', (keyId: string) => revokeApiKeyCascade(keyId, 'user:scott')],
    ['revokeKeysBeyondRole', () => revokeKeysBeyondRole('olive', null, 'user:scott')],
  ])('%s logs the underlying error', (_label, revoke) => {
    const key = mintFor('olive', ['read']).record;
    mockRecordRevoked.mockImplementationOnce(() => {
      throw new Error('audit insert failed');
    });

    expect(() => revoke(key.keyId)).toThrow();

    expect(mockLogError).toHaveBeenCalledWith(
      'Could not record the API key revocation audit event: audit insert failed',
    );
  });

  test('revokeKeysBeyondRole revokes the second key and closes both streams when the first audit fails', () => {
    const first = mintFor('olive', ['read'], 'one').record;
    const second = mintFor('olive', ['read'], 'two').record;
    mockRecordRevoked.mockImplementationOnce(() => {
      throw new Error('audit insert failed');
    });

    let thrown: unknown;
    try {
      revokeKeysBeyondRole('olive', null, 'user:scott');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toHaveLength(1);
    expect(statusOf(first.keyId)).not.toBeNull();
    expect(statusOf(second.keyId)).not.toBeNull();
    expect(mockCloseSseClients).toHaveBeenCalledTimes(2);
    expect(mockCloseStreams).toHaveBeenCalledTimes(2);
    expect(mockRecordRevoked).toHaveBeenCalledTimes(2);
  });
});

describe('replaying a revocation audit that failed to write', () => {
  function failNextAudit() {
    mockRecordRevoked.mockImplementationOnce(() => {
      throw new Error('audit insert failed');
    });
  }

  test('a retry after a failed audit writes the one missing row, once, and clears it', () => {
    const key = mintFor('olive', ['containers:update']).record;
    failNextAudit();
    expect(() => revokeKeysBeyondRole('olive', null, 'user:scott')).toThrow(AggregateError);
    expect(apiKeyStore.listPendingRevocationAudits()).toHaveLength(1);
    const revokedAt = statusOf(key.keyId);
    mockRecordRevoked.mockClear();

    // The key is already revoked, so the walk has nothing to revoke; only the replay writes.
    expect(revokeKeysBeyondRole('olive', null, 'user:scott')).toEqual([]);

    expect(mockRecordRevoked).toHaveBeenCalledTimes(1);
    expect(mockRecordRevoked).toHaveBeenCalledWith(key.keyId, 'user:scott', [key.keyId], revokedAt);
    expect(apiKeyStore.listPendingRevocationAudits()).toEqual([]);
    expect(statusOf(key.keyId)).toBe(revokedAt);

    mockRecordRevoked.mockClear();
    expect(revokeKeysBeyondRole('olive', null, 'user:scott')).toEqual([]);
    expect(mockRecordRevoked).not.toHaveBeenCalled();
  });

  test('a success writes its row once and leaves nothing to replay', () => {
    const key = mintFor('olive', ['read']).record;

    revokeApiKeyCascade(key.keyId, 'user:scott');
    revokeKeysBeyondRole('olive', null, 'user:scott');

    expect(mockRecordRevoked).toHaveBeenCalledTimes(1);
    expect(mockRecordRevoked).toHaveBeenCalledWith(key.keyId, 'user:scott', [key.keyId]);
    expect(apiKeyStore.listPendingRevocationAudits()).toEqual([]);
  });

  test('revokeApiKeyCascade replays the earlier miss before it audits its own revocation', () => {
    const first = mintFor('olive', ['read'], 'one').record;
    const second = mintFor('olive', ['read'], 'two').record;
    failNextAudit();
    expect(() => revokeApiKeyCascade(first.keyId, 'user:scott')).toThrow('audit insert failed');
    mockRecordRevoked.mockClear();

    revokeApiKeyCascade(second.keyId, 'user:scott');

    expect(mockRecordRevoked.mock.calls.map((call) => call[0])).toEqual([
      first.keyId,
      second.keyId,
    ]);
    expect(apiKeyStore.listPendingRevocationAudits()).toEqual([]);
    expect(statusOf(first.keyId)).not.toBeNull();
  });

  test('a replay that fails again keeps the marker and is reported with the new audit failure', () => {
    const first = mintFor('olive', ['read'], 'one').record;
    const second = mintFor('olive', ['read'], 'two').record;
    failNextAudit();
    expect(() => revokeApiKeyCascade(first.keyId, 'user:scott')).toThrow();
    mockRecordRevoked.mockImplementation(() => {
      throw new Error('audit still down');
    });

    let thrown: unknown;
    try {
      revokeApiKeyCascade(second.keyId, 'user:scott');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toHaveLength(2);
    expect(apiKeyStore.listPendingRevocationAudits()).toHaveLength(2);
    expect(statusOf(first.keyId)).not.toBeNull();
    expect(statusOf(second.keyId)).not.toBeNull();

    mockRecordRevoked.mockReset();
    revokeKeysBeyondRole('nobody', null, 'user:scott');
    expect(mockRecordRevoked).toHaveBeenCalledTimes(2);
    expect(apiKeyStore.listPendingRevocationAudits()).toEqual([]);
  });

  test('a replay failure is thrown even when the retry revokes nothing', () => {
    const key = mintFor('olive', ['read']).record;
    failNextAudit();
    expect(() => revokeApiKeyCascade(key.keyId, 'user:scott')).toThrow('audit insert failed');
    failNextAudit();

    expect(() => revokeKeysBeyondRole('olive', null, 'user:scott')).toThrow(AggregateError);

    expect(apiKeyStore.listPendingRevocationAudits()).toHaveLength(1);
    expect(statusOf(key.keyId)).not.toBeNull();
  });

  test('an unknown key still replays what is pending', () => {
    const key = mintFor('olive', ['read']).record;
    failNextAudit();
    expect(() => revokeApiKeyCascade(key.keyId, 'user:scott')).toThrow();

    expect(revokeApiKeyCascade('0'.repeat(12), 'user:scott')).toBeNull();

    expect(apiKeyStore.listPendingRevocationAudits()).toEqual([]);
  });
});

describe('revokeKeysBeyondRole', () => {
  test('skips a key that is gone from the store by the time it is revoked', () => {
    const live = mintFor('olive', ['read', 'admin']).record;
    const listed = vi
      .spyOn(apiKeyStore, 'listApiKeys')
      .mockReturnValue([{ ...live, keyId: 'vanished' }, live]);

    try {
      const revoked = revokeKeysBeyondRole('olive', 'viewer', 'user:scott');

      expect(revoked).toEqual([live.keyId]);
    } finally {
      listed.mockRestore();
    }
  });

  test('lowering to viewer revokes a wider key and its children, and keeps a read-only key', () => {
    const wide = mintFor('olive', ['read', 'containers:update'], 'wide').record;
    const wideChild = mintChild(wide.keyId, ['read'], 'wide-child').record;
    const readOnly = mintFor('olive', ['read'], 'read-only').record;

    const revoked = revokeKeysBeyondRole('olive', 'viewer', 'user:scott');

    expect(revoked.sort()).toEqual([wide.keyId, wideChild.keyId].sort());
    expect(statusOf(wide.keyId)).not.toBeNull();
    expect(statusOf(wideChild.keyId)).not.toBeNull();
    expect(statusOf(readOnly.keyId)).toBeNull();
    expect(apiKeyStore.findApiKeyById(wide.keyId)?.revokedBy).toBe('user:scott');
  });

  test('skips a key that was removed between the listing and the revoke', () => {
    const key = mintFor('olive', ['read', 'admin']).record;
    const listing = apiKeyStore.listApiKeys();
    db.prepare('DELETE FROM api_keys WHERE key_id = ?').run(key.keyId);
    const spy = vi.spyOn(apiKeyStore, 'listApiKeys').mockReturnValue(listing);

    expect(revokeKeysBeyondRole('olive', 'viewer', 'user:scott')).toEqual([]);

    spy.mockRestore();
    expect(mockRecordRevoked).not.toHaveBeenCalled();
  });

  test('a key holding a scope the new role lacks goes, even when its other scopes fit', () => {
    const key = mintFor('olive', ['read', 'admin']).record;

    revokeKeysBeyondRole('olive', 'operator', 'user:scott');

    expect(statusOf(key.keyId)).not.toBeNull();
  });

  test('keys within the new role are left alone', () => {
    const key = mintFor('olive', ['read', 'containers:update']).record;

    expect(revokeKeysBeyondRole('olive', 'operator', 'user:scott')).toEqual([]);
    expect(statusOf(key.keyId)).toBeNull();
  });

  test('a null role, an account that is gone, revokes every key the person minted', () => {
    const first = mintFor('olive', ['read'], 'one').record;
    const second = mintFor('olive', ['containers:update'], 'two').record;

    const revoked = revokeKeysBeyondRole('olive', null, 'user:scott');

    expect(revoked.sort()).toEqual([first.keyId, second.keyId].sort());
  });

  test("another person's keys are left alone", () => {
    const other = mintFor('pat', ['containers:update']).record;
    const bootstrap = mintFor('scott', ['api-keys:manage'], 'bootstrap').record;

    revokeKeysBeyondRole('olive', null, 'user:scott');

    expect(statusOf(other.keyId)).toBeNull();
    expect(statusOf(bootstrap.keyId)).toBeNull();
    expect(mockRecordRevoked).not.toHaveBeenCalled();
  });

  test('matches the creator name without regard to case, because over-revoking is the safe side', () => {
    const key = mintFor('Olive', ['containers:update']).record;

    revokeKeysBeyondRole('olive', 'viewer', 'user:scott');

    expect(statusOf(key.keyId)).not.toBeNull();
  });

  test('an already revoked key is not revoked again or audited again', () => {
    const key = mintFor('olive', ['containers:update']).record;
    const earlier = apiKeyStore.revokeApiKey(key.keyId, { revokedBy: 'user:scott' });
    // Its audit was already stored, so nothing is owed.
    apiKeyStore.clearPendingRevocationAudit(earlier?.pendingAuditId as number);

    expect(revokeKeysBeyondRole('olive', null, 'user:other')).toEqual([]);
    expect(mockRecordRevoked).not.toHaveBeenCalled();
    expect(apiKeyStore.findApiKeyById(key.keyId)?.revokedBy).toBe('user:scott');
  });
});
