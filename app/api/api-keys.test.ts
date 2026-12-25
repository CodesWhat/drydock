/**
 * Tests for the API key management router.
 *
 * The express Router is mocked so handlers can be called directly, but the
 * store is real and backed by SQLite: cascade revocation and the minting
 * ceiling are the whole point of this router, and a mocked store would only
 * assert that the code calls itself.
 */
import { createMockRequest, createMockResponse } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const {
  mockRouter,
  mockRecordCreated,
  mockRecordRevoked,
  mockCloseSseClients,
  mockRecordAuthzDenial,
} = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  mockRecordCreated: vi.fn(),
  mockRecordRevoked: vi.fn(),
  mockCloseSseClients: vi.fn(),
  mockRecordAuthzDenial: vi.fn(),
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));
vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));
vi.mock('./api-key-audit.js', () => ({
  recordApiKeyCreatedAuditEvent: mockRecordCreated,
  recordApiKeyRevokedAuditEvent: mockRecordRevoked,
}));
vi.mock('./sse.js', () => ({
  closeSseClientsForRevokedApiKeys: mockCloseSseClients,
}));
vi.mock('./authz-denial.js', () => ({ recordAuthzDenial: mockRecordAuthzDenial }));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
  },
}));

import * as apiKeyStore from '../store/api-key.js';
import type { Database } from '../store/db/driver.js';
import * as apiKeysRouter from './api-keys.js';
import {
  ANCESTOR_REVOKE_MESSAGE,
  EXPIRY_CEILING_MESSAGE,
  INVALID_CURSOR_MESSAGE,
  RESTRICTION_CEILING_MESSAGE,
  ROLE_CEILING_MESSAGE,
  SCOPE_CEILING_MESSAGE,
  SELF_REVOKE_MESSAGE,
  UNKNOWN_KEY_MESSAGE,
} from './api-keys.js';
import {
  getRouteRoleFloor,
  getRouteScope,
  MISSING_SCOPE_MESSAGE,
  ROLE_DENIED_MESSAGE,
} from './route-scopes.js';
import { trackApiKeyStream } from './session-streams.js';

type Handler = (req: unknown, res: unknown) => void;

function handlerFor(method: 'get' | 'post' | 'delete', routePath: string): Handler {
  const call = mockRouter[method].mock.calls.find((entry) => entry[0] === routePath);
  if (!call) {
    throw new Error(`No ${method.toUpperCase()} ${routePath} route registered`);
  }
  return call[call.length - 1] as Handler;
}

function sessionRequest(overrides: Record<string, unknown> = {}) {
  return createMockRequest({
    principal: { kind: 'session', username: 'scott' },
    ...overrides,
  });
}

function keyRequest(
  principal: { keyId: string; scopes: string[]; parentKeyId?: string | null },
  overrides: Record<string, unknown> = {},
) {
  return createMockRequest({
    principal: {
      kind: 'api-key',
      username: 'automation',
      parentKeyId: null,
      ...principal,
    },
    ...overrides,
  });
}

function bodyOf(res: ReturnType<typeof createMockResponse>): Record<string, unknown> {
  return (res.json as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as Record<
    string,
    unknown
  >;
}

function mint(name: string, scopes: string[], overrides: Record<string, unknown> = {}) {
  return apiKeyStore.createApiKey({
    name,
    scopes,
    createdBy: { kind: 'user', username: 'scott' },
    ...overrides,
  });
}

let db: Database;

/**
 * Reach past the store's projections. `findApiKeyById` hands back a copy, so
 * mutating one leaves the row the walk actually reads untouched, and a test
 * that did that would assert nothing.
 */
function setStoredParent(keyId: string, parentKeyId: string) {
  db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE key_id = ?').run(parentKeyId, keyId);
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  apiKeyStore.createCollections(db);
  apiKeysRouter.init();
});

afterEach(() => {
  db.close();
});

describe('route registration', () => {
  test('declares every route as api-keys:manage', () => {
    expect(getRouteScope(handlerFor('get', '/'))).toBe('api-keys:manage');
    expect(getRouteScope(handlerFor('post', '/'))).toBe('api-keys:manage');
    expect(getRouteScope(handlerFor('delete', '/:keyId'))).toBe('api-keys:manage');
  });

  test('puts revocation behind a destructive-action confirmation', () => {
    const deleteCall = mockRouter.delete.mock.calls.find((entry) => entry[0] === '/:keyId');
    expect(deleteCall).toHaveLength(3);
  });

  test('disables caching, so key material is never held by an intermediary', () => {
    expect(mockRouter.use).toHaveBeenCalledWith('nocache-middleware');
  });

  test('registers no verb that edits an existing key', () => {
    // No-self-extension is structural: there is nothing to PATCH.
    expect(mockRouter).not.toHaveProperty('patch.mock.calls.length', expect.anything());
    expect(Object.keys(mockRouter)).toStrictEqual(['use', 'get', 'post', 'delete']);
  });
});

describe('listing', () => {
  test('never returns the stored digest', () => {
    mint('ci', ['read']);
    const res = createMockResponse();

    handlerFor('get', '/')(sessionRequest(), res);

    const payload = bodyOf(res);
    expect(JSON.stringify(payload)).not.toContain('secretHash');
    expect((payload.data as unknown[])[0]).not.toHaveProperty('secretHash');
  });

  test('returns a display prefix rather than anything usable', () => {
    const created = mint('ci', ['read']);
    const res = createMockResponse();

    handlerFor('get', '/')(sessionRequest(), res);

    const [first] = bodyOf(res).data as Array<Record<string, unknown>>;
    expect(first.displayPrefix).toBe(`ddk_${created.record.keyId}…`);
    expect(JSON.stringify(bodyOf(res))).not.toContain(created.apiKey);
  });

  test('reports status per key', () => {
    const active = mint('active', ['read']);
    const revoked = mint('revoked', ['read']);
    apiKeyStore.revokeApiKey(revoked.record.keyId, { revokedBy: 'user:scott' });
    const res = createMockResponse();

    handlerFor('get', '/')(sessionRequest(), res);

    const byId = Object.fromEntries(
      (bodyOf(res).data as Array<Record<string, unknown>>).map((view) => [view.keyId, view.status]),
    );
    expect(byId[active.record.keyId]).toBe('active');
    expect(byId[revoked.record.keyId]).toBe('revoked');
  });

  test('reports an expired key as expired rather than active', () => {
    mint('short', ['read'], { expiresAt: new Date(Date.now() + 1_000).toISOString() });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 10_000));
    try {
      const res = createMockResponse();
      handlerFor('get', '/')(sessionRequest(), res);
      expect((bodyOf(res).data as Array<Record<string, unknown>>)[0].status).toBe('expired');
    } finally {
      vi.useRealTimers();
    }
  });

  test('surfaces revokedBy and rateLimitMax when present', () => {
    const created = mint('capped', ['read'], { rateLimitMax: 30 });
    apiKeyStore.revokeApiKey(created.record.keyId, { revokedBy: 'user:scott' });
    const res = createMockResponse();

    handlerFor('get', '/')(sessionRequest(), res);

    expect((bodyOf(res).data as Array<Record<string, unknown>>)[0]).toMatchObject({
      revokedBy: 'user:scott',
      rateLimitMax: 30,
    });
  });

  function listPage(query: Record<string, unknown> = {}) {
    const res = createMockResponse();
    handlerFor('get', '/')(sessionRequest({ query }), res);
    return { res, body: bodyOf(res) };
  }

  function idsOf(body: Record<string, unknown>): string[] {
    return (body.data as Array<Record<string, unknown>>).map((view) => view.keyId as string);
  }

  test('pages on a cursor rather than an offset', () => {
    for (let index = 0; index < 3; index += 1) {
      mint(`key-${index}`, ['read']);
    }

    const first = listPage({ limit: '2' }).body;

    expect(first).toMatchObject({ total: 3, limit: 2, hasMore: true });
    expect(first).not.toHaveProperty('offset');
    expect(idsOf(first).length).toBe(2);
    expect(typeof first.nextCursor).toBe('string');

    const second = listPage({ limit: '2', cursor: first.nextCursor }).body;

    expect(second).toMatchObject({ total: 3, limit: 2, hasMore: false });
    expect(second).not.toHaveProperty('nextCursor');
    expect(idsOf(second).length).toBe(1);
    expect(new Set([...idsOf(first), ...idsOf(second)]).size).toBe(3);
  });

  test('a key minted mid-walk cannot displace one that has not been read yet', () => {
    // The bug offset paging had: inserting at the head shifts every unread row
    // down by one, so the second page skips whatever landed on the boundary
    // and the walk can finish with hasMore false having never returned it.
    // Minting is exactly what an operator does while this screen is open.
    vi.useFakeTimers();
    try {
      const original: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        vi.setSystemTime(new Date(Date.UTC(2026, 8, 3, 0, 0, index)));
        original.push(mint(`key-${index}`, ['read']).record.keyId);
      }

      const first = listPage({ limit: '2' }).body;

      vi.setSystemTime(new Date(Date.UTC(2026, 8, 3, 0, 1, 0)));
      const midWalk = mint('minted-mid-walk', ['read']).record.keyId;

      const second = listPage({ limit: '2', cursor: first.nextCursor }).body;

      // The new key sorts ahead of the cursor, so this walk never sees it, and
      // the row it would have pushed off the boundary still arrives.
      expect([...idsOf(first), ...idsOf(second)]).toStrictEqual([...original].reverse());
      expect(idsOf(second)).not.toContain(midWalk);
      expect(second).toMatchObject({ total: 4, hasMore: false });
    } finally {
      vi.useRealTimers();
    }
  });

  test('breaks ties on the key id, so keys minted in the same millisecond still page', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-03T00:00:00.000Z'));
    try {
      const minted = [0, 1, 2].map((index) => mint(`same-ms-${index}`, ['read']).record.keyId);
      const createdAts = new Set(
        (listPage().body.data as Array<Record<string, unknown>>).map((view) => view.createdAt),
      );
      expect(createdAts.size).toBe(1);

      const walked: string[] = [];
      let cursor: unknown;
      for (let page = 0; page < 3; page += 1) {
        const body = listPage({ limit: '1', ...(cursor === undefined ? {} : { cursor }) }).body;
        walked.push(...idsOf(body));
        cursor = body.nextCursor;
      }

      expect(new Set(walked)).toEqual(new Set(minted));
      expect(cursor).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('walks keys minted at distinct times newest first', () => {
    vi.useFakeTimers();
    try {
      const minted: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        vi.setSystemTime(new Date(Date.UTC(2026, 8, 3, 0, 0, index)));
        minted.push(mint(`staggered-${index}`, ['read']).record.keyId);
      }

      const walked: string[] = [];
      let cursor: unknown;
      for (let page = 0; page < 3; page += 1) {
        const body = listPage({ limit: '1', ...(cursor === undefined ? {} : { cursor }) }).body;
        walked.push(...idsOf(body));
        cursor = body.nextCursor;
      }

      expect(walked).toStrictEqual([...minted].reverse());
      expect(cursor).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a hand-built cursor for a position the caller never received still works', () => {
    // By design. A cursor is a position in the sort order, not a capability:
    // it names public data (a timestamp and a key id) and reaches nothing the
    // caller could not reach by paging there.
    const only = mint('ci', ['read']).record;
    const cursor = Buffer.from(`${only.createdAt}|${only.keyId}`).toString('base64url');

    expect(listPage({ cursor }).body).toMatchObject({ data: [], total: 1, hasMore: false });
  });

  const CANONICAL_CURSOR = Buffer.from('2026-09-03T00:00:00.000Z|a1b2c3d4e5f6').toString(
    'base64url',
  );

  test.each([
    ['not base64 at all', '!!!!'],
    ['empty', ''],
    ['missing the separator', Buffer.from('2026-09-03T00:00:00.000Z').toString('base64url')],
    [
      'carrying a key id that is not 12 hex characters',
      Buffer.from('2026-09-03T00:00:00.000Z|nothex').toString('base64url'),
    ],
    [
      'carrying a timestamp that will not parse',
      Buffer.from('not-a-date|a1b2c3d4e5f6').toString('base64url'),
    ],
    [
      'carrying a timestamp outside the range a Date can hold',
      Buffer.from('275760-09-14T00:00:00.000Z|a1b2c3d4e5f6').toString('base64url'),
    ],
    [
      'carrying a timestamp in a shape the store never writes',
      Buffer.from('2026|a1b2c3d4e5f6').toString('base64url'),
    ],
    [
      'carrying a timestamp with no milliseconds',
      Buffer.from('2026-09-03T00:00:00Z|a1b2c3d4e5f6').toString('base64url'),
    ],
    [
      'carrying a timestamp at a non-UTC offset',
      Buffer.from('2026-09-03T02:00:00.000+02:00|a1b2c3d4e5f6').toString('base64url'),
    ],
    ['with trailing characters outside the alphabet', `${CANONICAL_CURSOR}!!!`],
    ['with trailing whitespace', `${CANONICAL_CURSOR} `],
    ['with padding it was not issued with', `${CANONICAL_CURSOR}=`],
    [
      'whose final character carries bits no byte of the payload uses',
      `${CANONICAL_CURSOR.slice(0, -1)}h`,
    ],
    ['repeated in the query string', ['one', 'two']],
  ])('rejects a cursor %s rather than silently restarting the walk', (_label, cursor) => {
    // Restarting from the top would loop a paging client forever, and Node's
    // base64 decoder drops characters outside the alphabet, so every
    // non-canonical spelling above decodes to a payload that would otherwise
    // have been accepted.
    mint('ci', ['read']);

    const { res, body } = listPage({ cursor });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(body.error).toBe(INVALID_CURSOR_MESSAGE);
  });

  test.each([
    ['before', 'zza1b2c3d4e5f6'],
    ['after', 'a1b2c3d4e5f6zz'],
  ])('rejects a cursor whose key id has extra characters %s 12 hex digits', (_label, keyId) => {
    mint('ci', ['read']);
    const cursor = Buffer.from(`2026-09-03T00:00:00.000Z|${keyId}`).toString('base64url');

    const { res, body } = listPage({ cursor });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(body.error).toBe(INVALID_CURSOR_MESSAGE);
  });

  test('accepts the cursor it issued, byte for byte', () => {
    for (let index = 0; index < 3; index += 1) {
      mint(`key-${index}`, ['read']);
    }

    const first = listPage({ limit: '2' }).body;
    const { res } = listPage({ limit: '2', cursor: first.nextCursor });

    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('falls back to the default limit for an unparseable one', () => {
    mint('ci', ['read']);

    expect(listPage({ limit: '10ms' }).body).toMatchObject({ limit: 50, hasMore: false });
  });

  test('does not read a leading plus as part of a limit', () => {
    mint('ci', ['read']);

    expect(listPage({ limit: '+5' }).body).toMatchObject({ limit: 50 });
  });

  test('reads the first value when limit arrives repeated', () => {
    // A repeated limit has a safe reading and a bad cursor does not, which is
    // why one falls back and the other 400s.
    mint('ci', ['read']);

    expect(listPage({ limit: ['2', '9999'] }).body).toMatchObject({ limit: 2 });
  });

  test('clamps an oversized limit', () => {
    mint('ci', ['read']);

    expect(listPage({ limit: '9999' }).body).toMatchObject({ limit: 200 });
  });

  test('returns an empty envelope before any key exists', () => {
    expect(listPage().body).toMatchObject({ data: [], total: 0, hasMore: false });
  });

  test('links carry the cursor, so a client can walk on the envelope alone', () => {
    for (let index = 0; index < 3; index += 1) {
      mint(`key-${index}`, ['read']);
    }

    const first = listPage({ limit: '2' }).body;
    const links = first._links as { self: string; next?: string };

    expect(links.self).toBe('/api/v1/api-keys?limit=2');
    expect(links.next).toBe(
      `/api/v1/api-keys?limit=2&cursor=${encodeURIComponent(first.nextCursor as string)}`,
    );

    const second = listPage({ limit: '2', cursor: first.nextCursor }).body;
    const secondLinks = second._links as { self: string; next?: string };

    expect(secondLinks.self).toBe(
      `/api/v1/api-keys?limit=2&cursor=${encodeURIComponent(first.nextCursor as string)}`,
    );
    expect(secondLinks).not.toHaveProperty('next');
  });
});

describe('creation', () => {
  test('returns the credential exactly once, on the 201', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(sessionRequest({ body: { name: 'wud-card', scopes: ['read'] } }), res);

    expect(res.status).toHaveBeenCalledWith(201);
    const credential = bodyOf(res).apiKey as string;
    expect(credential).toMatch(/^ddk_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);

    // Sliced past the fixed-width prefix rather than split on '_': base64url
    // includes the underscore, so splitting keeps only the secret's first
    // fragment and the assertion silently shrinks to whatever precedes the
    // first one. It also fails outright when that fragment is a single
    // character the response happens to contain elsewhere.
    const secret = credential.slice('ddk_'.length + 12 + 1);
    expect(secret).toHaveLength(43);

    // The list read afterwards must not contain it anywhere.
    const listRes = createMockResponse();
    handlerFor('get', '/')(sessionRequest(), listRes);
    expect(JSON.stringify(bodyOf(listRes))).not.toContain(secret);
    expect(JSON.stringify(bodyOf(listRes))).not.toContain(credential);
  });

  test('records the creation for audit', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(sessionRequest({ body: { name: 'ci', scopes: ['read'] } }), res);

    expect(mockRecordCreated).toHaveBeenCalledWith(bodyOf(res).keyId, 'user:scott', ['read']);
  });

  test('a session-minted key has no parent and never cascades', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(sessionRequest({ body: { name: 'root', scopes: ['read'] } }), res);

    expect(bodyOf(res)).toMatchObject({ parentKeyId: null, createdBy: 'user:scott' });
  });

  test('a key-minted key records its parent', () => {
    const parent = mint('bootstrap', ['api-keys:manage', 'read']);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: parent.record.keyId, scopes: ['api-keys:manage', 'read'] },
        { body: { name: 'child', scopes: ['read'] } },
      ),
      res,
    );

    expect(bodyOf(res)).toMatchObject({
      parentKeyId: parent.record.keyId,
      createdBy: `api-key:${parent.record.keyId}`,
    });
  });

  test('carries an optional per-key rate limit through', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      sessionRequest({ body: { name: 'chatty', scopes: ['read'], rateLimitMax: 25 } }),
      res,
    );

    expect(bodyOf(res)).toMatchObject({ rateLimitMax: 25 });
  });

  test.each([
    ['no body', undefined],
    ['a null body', null],
  ])('answers 400 for %s', (_label, body) => {
    const res = createMockResponse();

    handlerFor('post', '/')(sessionRequest({ body }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).error).toBe('API key scopes must be an array');
  });

  test.each([
    ['missing', undefined],
    ['a string', 'read'],
  ])('says scopes must be an array when they are %s', (_label, scopes) => {
    const res = createMockResponse();

    handlerFor('post', '/')(sessionRequest({ body: { name: 'ci', scopes } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).error).toBe('API key scopes must be an array');
  });

  test('names every unknown scope', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      sessionRequest({ body: { name: 'ci', scopes: ['read', 'nope', 'also:nope'] } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).error).toBe('Unknown API key scope(s): nope, also:nope');
  });

  test('falls back to an unnamed key being rejected rather than defaulted', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(sessionRequest({ body: { scopes: ['read'] } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test.each([
    ['an unknown scope', { name: 'x', scopes: ['containers:updates'] }],
    ['a non-string scope', { name: 'x', scopes: [7] }],
    ['scopes that are not an array', { name: 'x', scopes: 'read' }],
    ['a missing body', undefined],
  ])('rejects %s with 400', (_label, body) => {
    const res = createMockResponse();

    handlerFor('post', '/')(sessionRequest({ body }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('rejects an expiry in the past with 400', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      sessionRequest({
        body: { name: 'x', scopes: ['read'], expiresAt: '2020-01-01T00:00:00.000Z' },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('rethrows an unexpected store failure rather than answering 400', () => {
    const failure = new Error('loki exploded');
    const spy = vi.spyOn(apiKeyStore, 'createApiKey').mockImplementation(() => {
      throw failure;
    });
    try {
      expect(() =>
        handlerFor('post', '/')(
          sessionRequest({ body: { name: 'x', scopes: ['read'] } }),
          createMockResponse(),
        ),
      ).toThrow(failure);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a session that signed in with a recovery code', () => {
  const localIdentity = (assurance: 'password' | 'totp' | 'recovery') => ({
    type: 'local',
    subjectId: 's'.repeat(64),
    providerId: 'basic.default',
    assurance,
    factorVersion: 1,
    issuedAt: 1,
  });
  const recoverySession = (overrides: Record<string, unknown> = {}) =>
    sessionRequest({
      principal: { kind: 'session', username: 'scott', identity: localIdentity('recovery') },
      ...overrides,
    });

  test('cannot mint a key: 403 with the reason, and nothing is stored or audited', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(recoverySession({ body: { name: 'ci', scopes: ['read'] } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toStrictEqual({
      error:
        'A session that signed in with a recovery code cannot create API keys. Sign in with a code from your authenticator app and try again.',
      details: { reason: 'recovery-assurance' },
      code: 'forbidden',
    });
    expect(apiKeyStore.listApiKeys()).toStrictEqual([]);
    expect(mockRecordCreated).not.toHaveBeenCalled();
  });

  test('is refused before the body is looked at, so a malformed one is the same 403', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(recoverySession({ body: { scopes: 'not-an-array' } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res).details).toStrictEqual({ reason: 'recovery-assurance' });
  });

  test('can still list keys and revoke one', () => {
    const existing = mint('leaked', ['read']);
    const listRes = createMockResponse();
    handlerFor('get', '/')(recoverySession(), listRes);
    expect(listRes.status).toHaveBeenCalledWith(200);
    expect((bodyOf(listRes).data as unknown[]).length).toBe(1);

    const revokeRes = createMockResponse();
    handlerFor('delete', '/:keyId')(
      recoverySession({ params: { keyId: existing.record.keyId } }),
      revokeRes,
    );
    expect(revokeRes.status).toHaveBeenCalledWith(200);
    expect(apiKeyStore.findApiKeyById(existing.record.keyId)?.revokedAt).not.toBeNull();
  });

  test('revoking a key does not clear the pending key review', () => {
    const existing = mint('leaked', ['read']);
    const session = { apiKeyReviewPending: true };
    const revokeRes = createMockResponse();
    handlerFor('delete', '/:keyId')(
      recoverySession({ params: { keyId: existing.record.keyId }, session }),
      revokeRes,
    );
    expect(revokeRes.status).toHaveBeenCalledWith(200);
    expect(session.apiKeyReviewPending).toBe(true);
  });

  test.each([
    ['a code from the authenticator app', { identity: localIdentity('totp') }],
    ['a password and no factor', { identity: localIdentity('password') }],
    ['an OIDC provider', { identity: { type: 'oidc' } }],
    ['a release before two-factor support', {}],
  ])('a session that signed in with %s still mints', (_name, identity) => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      sessionRequest({
        principal: { kind: 'session', username: 'scott', ...identity },
        body: { name: 'ci', scopes: ['read'] },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('an API key caller is not a session and still mints within its ceiling', () => {
    const caller = mint('bootstrap', ['api-keys:manage', 'read']);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        { body: { name: 'child', scopes: ['read'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
  });
});

describe('the minting ceiling', () => {
  test('a key cannot mint scopes it does not hold', () => {
    const caller = mint('limited', ['api-keys:manage', 'read']);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        { body: { name: 'wider', scopes: ['admin'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toMatchObject({
      error: SCOPE_CEILING_MESSAGE,
      details: { scopes: ['admin'] },
    });
  });

  test('a key holding admin cannot mint api-keys:manage without holding it', () => {
    // admin implies every scope except this one, which is the whole reason
    // api-keys:manage is separate.
    const caller = mint('admin-manager', ['api-keys:manage', 'admin']);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['admin'] },
        { body: { name: 'escalated', scopes: ['api-keys:manage'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a key holding api-keys:manage can mint it', () => {
    const caller = mint('bootstrap', ['api-keys:manage']);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage'] },
        { body: { name: 'peer', scopes: ['api-keys:manage'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('an admin key can mint any ordinary scope, because admin implies them', () => {
    const caller = mint('ops', ['api-keys:manage', 'admin']);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'admin'] },
        { body: { name: 'narrow', scopes: ['read', 'containers:update'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('a session is not subject to the ceiling', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      sessionRequest({ body: { name: 'anything', scopes: ['admin', 'api-keys:manage'] } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('an expiring key cannot mint a never-expiring child', () => {
    const caller = mint('short-lived', ['api-keys:manage', 'read'], {
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        { body: { name: 'immortal', scopes: ['read'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toMatchObject({ error: EXPIRY_CEILING_MESSAGE });
  });

  test('an expiring key cannot mint a longer-lived child', () => {
    const caller = mint('short-lived', ['api-keys:manage', 'read'], {
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        {
          body: {
            name: 'longer',
            scopes: ['read'],
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
        },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('an expiring key can mint a shorter-lived child', () => {
    const caller = mint('short-lived', ['api-keys:manage', 'read'], {
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        {
          body: {
            name: 'shorter',
            scopes: ['read'],
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
  });

  test.each([
    ['exactly its own expiry', 0, 201],
    ['one millisecond past its own expiry', 1, 403],
  ])('an expiring key minting a child with %s answers %i', (_label, extraMs, status) => {
    const expiresAt = Date.now() + 600_000;
    const caller = mint('short-lived', ['api-keys:manage', 'read'], {
      expiresAt: new Date(expiresAt).toISOString(),
    });
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        {
          body: {
            name: 'child',
            scopes: ['read'],
            expiresAt: new Date(expiresAt + extraMs).toISOString(),
          },
        },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(status);
  });

  test('a never-expiring key may mint a never-expiring child', () => {
    const caller = mint('eternal', ['api-keys:manage', 'read']);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        { body: { name: 'child', scopes: ['read'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('an unparseable requested expiry falls through to the store validator', () => {
    const caller = mint('short-lived', ['api-keys:manage', 'read'], {
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage', 'read'] },
        { body: { name: 'bad', scopes: ['read'], expiresAt: 'not-a-date' } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('a caller key that no longer exists is not treated as expiring', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: 'ffffffffffff', scopes: ['api-keys:manage', 'read'] },
        { body: { name: 'orphan', scopes: ['read'] } },
      ),
      res,
    );

    // The store still refuses, because the parent it would record is unknown.
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('revocation', () => {
  test('cascades three deep in one call and reports the count', () => {
    const root = mint('root', ['api-keys:manage']);
    const child = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });
    const grandchild = apiKeyStore.createApiKey({
      name: 'grandchild',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: child.record.keyId },
    });
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(sessionRequest({ params: { keyId: root.record.keyId } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res).cascadeCount).toBe(3);
    expect(bodyOf(res).revokedKeyIds).toStrictEqual([
      root.record.keyId,
      child.record.keyId,
      grandchild.record.keyId,
    ]);
  });

  test('a session-minted key is never cascaded by an unrelated revocation', () => {
    const root = mint('root', ['api-keys:manage']);
    const sibling = mint('sibling', ['read']);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(sessionRequest({ params: { keyId: root.record.keyId } }), res);

    expect(bodyOf(res).revokedKeyIds).toStrictEqual([root.record.keyId]);
    expect(apiKeyStore.findApiKeyById(sibling.record.keyId)?.revokedAt).toBeNull();
  });

  test('closes the SSE streams every revoked key had open', () => {
    const root = mint('root', ['api-keys:manage']);
    const child = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });

    handlerFor('delete', '/:keyId')(
      sessionRequest({ params: { keyId: root.record.keyId } }),
      createMockResponse(),
    );

    // The whole cascade, not just the named key: the child's stream was opened
    // with a credential that is no longer valid either.
    expect(mockCloseSseClients).toHaveBeenCalledWith([root.record.keyId, child.record.keyId]);
  });

  test('closes the stats streams a revoked key and the keys it minted had open', () => {
    const root = mint('root', ['api-keys:manage']);
    const child = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });
    const unrelated = mint('unrelated', ['read']);
    const closeRootStream = vi.fn();
    const closeChildStream = vi.fn();
    const closeUnrelatedStream = vi.fn();
    const principalFor = (keyId: string) =>
      ({ kind: 'api-key', username: 'k', keyId, scopes: ['read'], parentKeyId: null }) as const;
    trackApiKeyStream(principalFor(root.record.keyId), closeRootStream);
    trackApiKeyStream(principalFor(child.record.keyId), closeChildStream);
    trackApiKeyStream(principalFor(unrelated.record.keyId), closeUnrelatedStream);

    handlerFor('delete', '/:keyId')(
      sessionRequest({ params: { keyId: root.record.keyId } }),
      createMockResponse(),
    );

    expect(closeRootStream).toHaveBeenCalledTimes(1);
    expect(closeChildStream).toHaveBeenCalledTimes(1);
    expect(closeUnrelatedStream).not.toHaveBeenCalled();
  });

  test('does not touch the SSE streams when the revocation is refused', () => {
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(sessionRequest({ params: { keyId: 'nosuchkey000' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockCloseSseClients).not.toHaveBeenCalled();
  });

  test('records the revocation for audit', () => {
    const created = mint('ci', ['read']);

    handlerFor('delete', '/:keyId')(
      sessionRequest({ params: { keyId: created.record.keyId } }),
      createMockResponse(),
    );

    expect(mockRecordRevoked).toHaveBeenCalledWith(created.record.keyId, 'user:scott', [
      created.record.keyId,
    ]);
  });

  test('a key cannot revoke itself', () => {
    const caller = mint('self', ['api-keys:manage']);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage'] },
        { params: { keyId: caller.record.keyId } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toMatchObject({ error: SELF_REVOKE_MESSAGE });
  });

  test('a key cannot revoke the key that minted it', () => {
    // Either would let a compromised key cut the branch it is being hunted
    // from.
    const parent = mint('parent', ['api-keys:manage']);
    const child = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['api-keys:manage'],
      createdBy: { kind: 'api-key', keyId: parent.record.keyId },
    });
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      keyRequest(
        {
          keyId: child.record.keyId,
          scopes: ['api-keys:manage'],
          parentKeyId: parent.record.keyId,
        },
        { params: { keyId: parent.record.keyId } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toMatchObject({ error: ANCESTOR_REVOKE_MESSAGE });
  });

  test('a key cannot revoke a grandparent, only the immediate parent was checked', () => {
    const root = mint('root', ['api-keys:manage']);
    const child = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['api-keys:manage'],
      createdBy: { kind: 'api-key', keyId: root.record.keyId },
    });
    const grandchild = apiKeyStore.createApiKey({
      name: 'grandchild',
      scopes: ['api-keys:manage'],
      createdBy: { kind: 'api-key', keyId: child.record.keyId },
    });
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      keyRequest(
        {
          keyId: grandchild.record.keyId,
          scopes: ['api-keys:manage'],
          parentKeyId: child.record.keyId,
        },
        { params: { keyId: root.record.keyId } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toMatchObject({ error: ANCESTOR_REVOKE_MESSAGE });
    // Nothing was revoked: cutting the root would take the whole chain,
    // including the caller, which is exactly the escape the rule blocks.
    for (const keyId of [root.record.keyId, child.record.keyId, grandchild.record.keyId]) {
      expect(apiKeyStore.findApiKeyById(keyId)?.revokedAt).toBeNull();
    }
    expect(mockRecordRevoked).not.toHaveBeenCalled();
  });

  test('the walk terminates on a parent chain that loops', () => {
    // Not reachable through the API — a parent always predates its child — but
    // the chain is read back off a JSON file on disk, and an unbounded walk
    // over a corrupted one would hang the process rather than answer a request.
    const first = mint('first', ['api-keys:manage']);
    const second = mint('second', ['api-keys:manage']);
    const target = mint('target', ['read']);
    setStoredParent(first.record.keyId, second.record.keyId);
    setStoredParent(second.record.keyId, first.record.keyId);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      keyRequest(
        {
          keyId: first.record.keyId,
          scopes: ['api-keys:manage'],
          parentKeyId: second.record.keyId,
        },
        { params: { keyId: target.record.keyId } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('a caller whose parent has been pruned from the store still revokes', () => {
    const caller = mint('orphan', ['api-keys:manage']);
    const target = mint('target', ['read']);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      keyRequest(
        {
          keyId: caller.record.keyId,
          scopes: ['api-keys:manage'],
          parentKeyId: 'ffffffffffff',
        },
        { params: { keyId: target.record.keyId } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('a key may revoke an unrelated key', () => {
    const caller = mint('manager', ['api-keys:manage']);
    const target = mint('target', ['read']);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      keyRequest(
        { keyId: caller.record.keyId, scopes: ['api-keys:manage'] },
        { params: { keyId: target.record.keyId } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockRecordRevoked).toHaveBeenCalledWith(
      target.record.keyId,
      `api-key:${caller.record.keyId}`,
      [target.record.keyId],
    );
  });

  test('an unknown key is a 404', () => {
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(sessionRequest({ params: { keyId: 'ffffffffffff' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(bodyOf(res)).toMatchObject({ error: UNKNOWN_KEY_MESSAGE });
  });

  test('reads a repeated path parameter as its first value', () => {
    const created = mint('ci', ['read']);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      sessionRequest({ params: { keyId: [created.record.keyId, 'other'] } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('an anonymous principal', () => {
  const anonymousRequest = (overrides: Record<string, unknown> = {}) =>
    createMockRequest({
      principal: { kind: 'anonymous', username: 'anonymous' },
      ...overrides,
    });

  test('cannot mint a key: 403 with the reason, and nothing is stored or audited', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      anonymousRequest({ body: { name: 'persist', scopes: ['admin'], expiresAt: null } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toStrictEqual({
      error: 'Anonymous access cannot create API keys. Sign in as a named user and try again.',
      details: { reason: 'anonymous-enrollment' },
      code: 'forbidden',
    });
    expect(apiKeyStore.listApiKeys()).toStrictEqual([]);
    expect(mockRecordCreated).not.toHaveBeenCalled();
  });

  test('is refused before the body is looked at, so a malformed one is the same 403', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(anonymousRequest({ body: { scopes: 'not-an-array' } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res).details).toStrictEqual({ reason: 'anonymous-enrollment' });
  });

  test('can still list keys and revoke one, so an operator can clean up', () => {
    const existing = mint('ci', ['read']);
    const listRes = createMockResponse();
    handlerFor('get', '/')(anonymousRequest(), listRes);
    expect(listRes.status).toHaveBeenCalledWith(200);

    const revokeRes = createMockResponse();
    handlerFor('delete', '/:keyId')(
      anonymousRequest({ params: { keyId: existing.record.keyId } }),
      revokeRes,
    );
    expect(revokeRes.status).toHaveBeenCalledWith(200);
  });
});

describe('principal fallbacks', () => {
  test('attributes a creation with no principal to an unknown user', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(createMockRequest({ body: { name: 'orphan', scopes: ['read'] } }), res);

    expect(bodyOf(res)).toMatchObject({ createdBy: 'user:unknown' });
  });

  test('attributes a revocation with no principal to an unknown user', () => {
    const created = mint('ci', ['read']);

    handlerFor('delete', '/:keyId')(
      createMockRequest({ params: { keyId: created.record.keyId } }),
      createMockResponse(),
    );

    expect(mockRecordRevoked).toHaveBeenCalledWith(created.record.keyId, 'user:unknown', [
      created.record.keyId,
    ]);
  });
});

function roleRequest(
  role: 'viewer' | 'operator' | 'admin',
  username: string,
  overrides: Record<string, unknown> = {},
) {
  return createMockRequest({
    principal: { kind: 'session', username, role },
    ...overrides,
  });
}

function mintFor(username: string, scopes: string[], name = `${username}-key`) {
  return apiKeyStore.createApiKey({ name, scopes, createdBy: { kind: 'user', username } });
}

function listedKeyIds(res: ReturnType<typeof createMockResponse>): string[] {
  return (bodyOf(res).data as { keyId: string }[]).map((entry) => entry.keyId).sort();
}

describe('operator access', () => {
  test('every route reaches an operator, and declares api-keys:manage as its scope', () => {
    for (const [method, routePath] of [
      ['get', '/'],
      ['post', '/'],
      ['delete', '/:keyId'],
    ] as const) {
      expect(getRouteRoleFloor(handlerFor(method, routePath))).toBe('operator');
      expect(getRouteScope(handlerFor(method, routePath))).toBe('api-keys:manage');
    }
  });

  test('an operator mints a key inside their role: 201, owned by them, audited', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      roleRequest('operator', 'olive', {
        body: { name: 'deploy', scopes: ['read', 'containers:update', 'triggers:test'] },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(bodyOf(res)).toMatchObject({
      createdBy: 'user:olive',
      parentKeyId: null,
      scopes: ['read', 'containers:update', 'triggers:test'],
    });
    expect(mockRecordCreated).toHaveBeenCalledWith(bodyOf(res).keyId, 'user:olive', [
      'read',
      'containers:update',
      'triggers:test',
    ]);
  });

  test.each([
    ['admin', ['admin']],
    ['api-keys:manage', ['api-keys:manage']],
    ['both', ['admin', 'api-keys:manage']],
    ['one among allowed scopes', ['read', 'admin', 'containers:update']],
  ])('an operator asking for %s is refused with 403 and nothing is stored', (_label, scopes) => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      roleRequest('operator', 'olive', { body: { name: 'wider', scopes } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toStrictEqual({
      error: ROLE_CEILING_MESSAGE,
      code: 'forbidden',
      details: {
        scopes: scopes.filter((scope) => scope === 'admin' || scope === 'api-keys:manage'),
      },
    });
    expect(apiKeyStore.listApiKeys()).toStrictEqual([]);
    expect(mockRecordCreated).not.toHaveBeenCalled();
  });

  test('a refused ceiling is recorded as an authorization denial', () => {
    handlerFor('post', '/')(
      roleRequest('operator', 'olive', { body: { name: 'wider', scopes: ['admin'] } }),
      createMockResponse(),
    );

    expect(mockRecordAuthzDenial).toHaveBeenCalledTimes(1);
    expect(mockRecordAuthzDenial.mock.calls[0][1]).toStrictEqual({ scope: 'api-keys:manage' });
  });

  test('an unknown scope is still a 400, not a ceiling answer', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      roleRequest('operator', 'olive', { body: { name: 'typo', scopes: ['containers:updates'] } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockRecordAuthzDenial).not.toHaveBeenCalled();
  });

  test('an admin session is held to nothing: every scope mints, and no denial is recorded', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      roleRequest('admin', 'ada', {
        body: { name: 'everything', scopes: ['admin', 'api-keys:manage', 'read'] },
      }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockRecordAuthzDenial).not.toHaveBeenCalled();
  });

  test('an operator lists their own keys and the keys those keys minted, and nobody elses', () => {
    const mine = mintFor('olive', ['read', 'api-keys:manage'], 'mine');
    const minted = apiKeyStore.createApiKey({
      name: 'minted-by-mine',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: mine.record.keyId },
    });
    mintFor('olive', ['read'], 'mine-two');
    mintFor('pat', ['containers:update'], 'pats');
    mintFor('scott', ['admin'], 'admins');
    const res = createMockResponse();

    handlerFor('get', '/')(roleRequest('operator', 'olive'), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const ids = listedKeyIds(res);
    expect(ids).toHaveLength(3);
    expect(ids).toContain(mine.record.keyId);
    expect(ids).toContain(minted.record.keyId);
    expect(bodyOf(res).total).toBe(3);
    expect(bodyOf(res).hasMore).toBe(false);
  });

  test('an operator with no keys sees an empty list, not the keys of others', () => {
    mintFor('scott', ['admin']);
    const res = createMockResponse();

    handlerFor('get', '/')(roleRequest('operator', 'olive'), res);

    expect(bodyOf(res).data).toStrictEqual([]);
    expect(bodyOf(res).total).toBe(0);
  });

  test('paging is over the keys the operator can see', () => {
    for (let index = 0; index < 3; index += 1) {
      mintFor('olive', ['read'], `mine-${index}`);
      mintFor('scott', ['read'], `theirs-${index}`);
    }
    const first = createMockResponse();

    handlerFor('get', '/')(roleRequest('operator', 'olive', { query: { limit: '2' } }), first);

    expect(bodyOf(first).total).toBe(3);
    expect(bodyOf(first).hasMore).toBe(true);
    const second = createMockResponse();
    handlerFor('get', '/')(
      roleRequest('operator', 'olive', {
        query: { limit: '2', cursor: bodyOf(first).nextCursor },
      }),
      second,
    );
    expect(bodyOf(second).hasMore).toBe(false);
    expect(
      [...listedKeyIds(first), ...listedKeyIds(second)].every(
        (keyId) => apiKeyStore.findApiKeyById(keyId)?.createdBy === 'user:olive',
      ),
    ).toBe(true);
    expect(listedKeyIds(first).length + listedKeyIds(second).length).toBe(3);
  });

  test('an admin session still lists everything', () => {
    mintFor('olive', ['read']);
    mintFor('pat', ['read']);
    mintFor('scott', ['admin']);
    const res = createMockResponse();

    handlerFor('get', '/')(roleRequest('admin', 'ada'), res);

    expect(bodyOf(res).total).toBe(3);
  });

  test('a key caller still lists everything, as before', () => {
    const caller = mintFor('scott', ['api-keys:manage']);
    mintFor('olive', ['read']);
    const res = createMockResponse();

    handlerFor('get', '/')(
      keyRequest({ keyId: caller.record.keyId, scopes: ['api-keys:manage'] }),
      res,
    );

    expect(bodyOf(res).total).toBe(2);
  });

  test('an operator revokes their own key and the keys it minted', () => {
    const mine = mintFor('olive', ['read', 'api-keys:manage']);
    const minted = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: mine.record.keyId },
    });
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      roleRequest('operator', 'olive', { params: { keyId: mine.record.keyId } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res).cascadeCount).toBe(2);
    expect(apiKeyStore.findApiKeyById(minted.record.keyId)?.revokedAt).not.toBeNull();
    expect(mockRecordRevoked).toHaveBeenCalledWith(mine.record.keyId, 'user:olive', [
      mine.record.keyId,
      minted.record.keyId,
    ]);
  });

  test('an operator can revoke a descendant of their key directly', () => {
    const mine = mintFor('olive', ['read', 'api-keys:manage']);
    const minted = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: mine.record.keyId },
    });
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      roleRequest('operator', 'olive', { params: { keyId: minted.record.keyId } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(apiKeyStore.findApiKeyById(mine.record.keyId)?.revokedAt).toBeNull();
  });

  test("an operator cannot revoke an admin's key: it answers 404 and the key stays live", () => {
    const admins = mintFor('scott', ['admin']);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      roleRequest('operator', 'olive', { params: { keyId: admins.record.keyId } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(bodyOf(res)).toStrictEqual({ error: UNKNOWN_KEY_MESSAGE, code: 'not-found' });
    expect(apiKeyStore.findApiKeyById(admins.record.keyId)?.revokedAt).toBeNull();
    expect(mockRecordRevoked).not.toHaveBeenCalled();
  });

  test("an operator cannot revoke another operator's key, and a missing key looks the same", () => {
    const pats = mintFor('pat', ['containers:update']);
    const refused = createMockResponse();
    const missing = createMockResponse();

    handlerFor('delete', '/:keyId')(
      roleRequest('operator', 'olive', { params: { keyId: pats.record.keyId } }),
      refused,
    );
    handlerFor('delete', '/:keyId')(
      roleRequest('operator', 'olive', { params: { keyId: 'f'.repeat(12) } }),
      missing,
    );

    expect(refused.status).toHaveBeenCalledWith(404);
    expect(bodyOf(refused)).toStrictEqual(bodyOf(missing));
    expect(apiKeyStore.findApiKeyById(pats.record.keyId)?.revokedAt).toBeNull();
  });

  test('an admin session revokes any key, as before', () => {
    const theirs = mintFor('olive', ['read']);
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      roleRequest('admin', 'ada', { params: { keyId: theirs.record.keyId } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('an operator who signed in with a recovery code still cannot mint, but can list and revoke their own', () => {
    const identity = {
      type: 'local',
      subjectId: 's'.repeat(64),
      providerId: 'basic.default',
      assurance: 'recovery',
      factorVersion: 1,
      issuedAt: 1,
    };
    const recoveryOperator = (overrides: Record<string, unknown> = {}) =>
      createMockRequest({
        principal: { kind: 'session', username: 'olive', role: 'operator', identity },
        ...overrides,
      });
    const mine = mintFor('olive', ['read']);

    const mintRes = createMockResponse();
    handlerFor('post', '/')(recoveryOperator({ body: { name: 'ci', scopes: ['read'] } }), mintRes);
    expect(mintRes.status).toHaveBeenCalledWith(403);
    expect(bodyOf(mintRes).details).toStrictEqual({ reason: 'recovery-assurance' });
    expect(apiKeyStore.listApiKeys()).toHaveLength(1);

    const listRes = createMockResponse();
    handlerFor('get', '/')(recoveryOperator(), listRes);
    expect(listedKeyIds(listRes)).toStrictEqual([mine.record.keyId]);

    const revokeRes = createMockResponse();
    handlerFor('delete', '/:keyId')(
      recoveryOperator({ params: { keyId: mine.record.keyId } }),
      revokeRes,
    );
    expect(revokeRes.status).toHaveBeenCalledWith(200);
  });

  test('a key an operator minted can never manage keys, so it cannot mint a wider child', () => {
    const created = createMockResponse();
    handlerFor('post', '/')(
      roleRequest('operator', 'olive', {
        body: { name: 'deploy', scopes: ['read', 'containers:update'] },
      }),
      created,
    );
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: bodyOf(created).keyId as string, scopes: ['read', 'containers:update'] },
        { body: { name: 'child', scopes: ['read'] } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toMatchObject({ error: MISSING_SCOPE_MESSAGE });
  });
});

describe('viewer access', () => {
  test.each([
    ['get', '/', {}],
    ['post', '/', { body: { name: 'ci', scopes: ['read'] } }],
    ['delete', '/:keyId', { params: { keyId: 'a'.repeat(12) } }],
  ] as const)(
    'a viewer is denied on %s %s, before the handler runs',
    (method, routePath, overrides) => {
      mintFor('viewer-person', ['read']);
      const res = createMockResponse();

      handlerFor(method, routePath)(roleRequest('viewer', 'viewer-person', overrides), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(bodyOf(res)).toMatchObject({
        error: ROLE_DENIED_MESSAGE,
        details: { requiredScope: 'api-keys:manage', requiredRole: 'operator' },
      });
      expect(apiKeyStore.listApiKeys()).toHaveLength(1);
      expect(mockRecordAuthzDenial).toHaveBeenCalledTimes(1);
    },
  );
});

describe('restrictions', () => {
  const MANAGE_SCOPES = ['api-keys:manage', 'read'];

  function restrictedCaller(restrictions: apiKeyStore.ApiKeyRestrictions) {
    const parent = mint('restricted-parent', MANAGE_SCOPES, { restrictions });
    return {
      parent,
      request: (body: Record<string, unknown>) =>
        keyRequest(
          {
            keyId: parent.record.keyId,
            scopes: MANAGE_SCOPES,
            restrictions,
          } as Parameters<typeof keyRequest>[0],
          { body },
        ),
    };
  }

  test('a session mints a restricted key, and create, list and audit all carry it', () => {
    const res = createMockResponse();
    const restrictions = { agents: ['edge-a', 'local'], groups: ['media'] };

    handlerFor('post', '/')(
      sessionRequest({ body: { name: 'media-bot', scopes: ['read'], restrictions } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(bodyOf(res)).toMatchObject({ restrictions });
    expect(mockRecordCreated).toHaveBeenCalledWith(
      bodyOf(res).keyId,
      'user:scott',
      ['read'],
      restrictions,
    );

    const listRes = createMockResponse();
    handlerFor('get', '/')(sessionRequest(), listRes);
    expect((bodyOf(listRes).data as { restrictions: unknown }[])[0].restrictions).toEqual(
      restrictions,
    );
  });

  test('an unrestricted key has no restrictions in any response', () => {
    const res = createMockResponse();
    handlerFor('post', '/')(sessionRequest({ body: { name: 'plain', scopes: ['read'] } }), res);
    expect(bodyOf(res)).not.toHaveProperty('restrictions');

    const listRes = createMockResponse();
    handlerFor('get', '/')(sessionRequest(), listRes);
    expect((bodyOf(listRes).data as object[])[0]).not.toHaveProperty('restrictions');
  });

  test('the list response hands back copies of the stored restrictions', () => {
    mint('media-bot', ['read'], { restrictions: { agents: ['edge-a'] } });
    const first = createMockResponse();
    handlerFor('get', '/')(sessionRequest(), first);
    (
      (bodyOf(first).data as { restrictions: { agents: string[] } }[])[0].restrictions
        .agents as string[]
    ).push('tampered');

    const second = createMockResponse();
    handlerFor('get', '/')(sessionRequest(), second);
    expect(
      (bodyOf(second).data as { restrictions: { agents: string[] } }[])[0].restrictions.agents,
    ).toEqual(['edge-a']);
  });

  test.each([
    ['an empty dimension', { agents: [] }, /agents must not be empty/],
    ['an unknown dimension', { agent: ['edge-a'] }, /Unknown API key restriction/],
    ['a non-object', 'edge-a', /must be an object/],
    ['a blank entry', { groups: [' '] }, /non-empty strings/],
  ])('rejects %s with 400 and stores nothing', (_label, restrictions, message) => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      sessionRequest({ body: { name: 'bad', scopes: ['read'], restrictions } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).error).toMatch(message);
    expect(apiKeyStore.listApiKeys()).toEqual([]);
    expect(mockRecordCreated).not.toHaveBeenCalled();
  });

  test.each([
    ['an empty object', {}],
    ['null', null],
  ])('%s as restrictions mints an unrestricted key', (_label, restrictions) => {
    const res = createMockResponse();
    handlerFor('post', '/')(
      sessionRequest({ body: { name: 'empty', scopes: ['read'], restrictions } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(bodyOf(res)).not.toHaveProperty('restrictions');
    expect(mockRecordCreated).toHaveBeenCalledWith(bodyOf(res).keyId, 'user:scott', ['read']);
  });

  test('an unrestricted key may mint a restricted one', () => {
    const parent = mint('open', MANAGE_SCOPES);
    const res = createMockResponse();

    handlerFor('post', '/')(
      keyRequest(
        { keyId: parent.record.keyId, scopes: MANAGE_SCOPES },
        { body: { name: 'child', scopes: ['read'], restrictions: { agents: ['edge-a'] } } },
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(bodyOf(res)).toMatchObject({ restrictions: { agents: ['edge-a'] } });
  });

  describe('a restricted key minting', () => {
    test('may narrow to a subset of its own list, and add a dimension', () => {
      const caller = restrictedCaller({ agents: ['edge-a', 'edge-b'], groups: ['media'] });
      const res = createMockResponse();

      handlerFor('post', '/')(
        caller.request({
          name: 'narrower',
          scopes: ['read'],
          restrictions: { agents: ['edge-b'], groups: ['media'], watchers: ['prod'] },
        }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(201);
      expect(bodyOf(res)).toMatchObject({
        parentKeyId: caller.parent.record.keyId,
        restrictions: { agents: ['edge-b'], groups: ['media'], watchers: ['prod'] },
      });
    });

    test('may mint a child with exactly its own restrictions', () => {
      const caller = restrictedCaller({ agents: ['edge-a'] });
      const res = createMockResponse();

      handlerFor('post', '/')(
        caller.request({ name: 'same', scopes: ['read'], restrictions: { agents: ['edge-a'] } }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(201);
    });

    test.each([
      ['widening a list', { agents: ['edge-a', 'edge-z'] }, ['agents']],
      ['swapping a value', { agents: ['edge-z'] }, ['agents']],
      ['dropping a dimension', { watchers: ['prod'] }, ['agents']],
      ['omitting restrictions', undefined, ['agents']],
      ['an empty restrictions object', {}, ['agents']],
    ])('is refused with 403 for %s, and nothing is stored', (_label, restrictions, exceeded) => {
      const caller = restrictedCaller({ agents: ['edge-a'] });
      const res = createMockResponse();

      handlerFor('post', '/')(
        caller.request({ name: 'wider', scopes: ['read'], restrictions }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(bodyOf(res)).toStrictEqual({
        error: RESTRICTION_CEILING_MESSAGE,
        code: 'forbidden',
        details: { restrictions: exceeded },
      });
      expect(apiKeyStore.listApiKeys()).toHaveLength(1);
      expect(mockRecordCreated).not.toHaveBeenCalled();
    });

    test('names every dimension it dropped', () => {
      const caller = restrictedCaller({ agents: ['edge-a'], groups: ['media'] });
      const res = createMockResponse();

      handlerFor('post', '/')(caller.request({ name: 'wider', scopes: ['read'] }), res);

      expect(bodyOf(res)).toMatchObject({ details: { restrictions: ['agents', 'groups'] } });
    });

    test('still gets a 400 for malformed restrictions before any ceiling answer', () => {
      const caller = restrictedCaller({ agents: ['edge-a'] });
      const res = createMockResponse();

      handlerFor('post', '/')(
        caller.request({ name: 'bad', scopes: ['read'], restrictions: { agents: [] } }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });
});

describe('keys owned by an OIDC identity', () => {
  function oidcRequest(username: string, identityId: string, overrides = {}) {
    return createMockRequest({
      principal: { kind: 'oidc', username, identityId, role: 'operator' },
      ...overrides,
    });
  }

  function mintAsOidc(username: string, identityId: string, name = 'deploy') {
    const res = createMockResponse();
    handlerFor('post', '/')(
      oidcRequest(username, identityId, { body: { name, scopes: ['read'] } }),
      res,
    );
    expect(res.status).toHaveBeenCalledWith(201);
    return bodyOf(res);
  }

  test('a key an OIDC user mints is owned by the identity, with the name kept for display', () => {
    const minted = mintAsOidc('olive', 'id-olive');

    expect(minted).toMatchObject({ createdBy: 'user:oidc:id-olive', createdByName: 'olive' });
    expect(mockRecordCreated).toHaveBeenCalledWith(minted.keyId, 'user:oidc:id-olive', ['read']);
    expect(apiKeyStore.findApiKeyById(minted.keyId as string)).toMatchObject({
      createdBy: 'user:oidc:id-olive',
      createdByName: 'olive',
    });
  });

  test('a session an OIDC login minted is owned the same way', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      createMockRequest({
        principal: {
          kind: 'session',
          username: 'olive',
          role: 'operator',
          identity: { type: 'oidc', identityId: 'id-olive' },
        },
        body: { name: 'deploy', scopes: ['read'] },
      }),
      res,
    );

    expect(bodyOf(res)).toMatchObject({ createdBy: 'user:oidc:id-olive', createdByName: 'olive' });
  });

  test('a local user mints exactly as before: by name, with no display name', () => {
    const res = createMockResponse();

    handlerFor('post', '/')(
      roleRequest('operator', 'olive', { body: { name: 'deploy', scopes: ['read'] } }),
      res,
    );

    expect(bodyOf(res).createdBy).toBe('user:olive');
    expect(bodyOf(res)).not.toHaveProperty('createdByName');
  });

  test('lists the identity own keys, and a rename at the IdP keeps them', () => {
    const minted = mintAsOidc('olive', 'id-olive');
    const before = createMockResponse();
    const after = createMockResponse();

    handlerFor('get', '/')(oidcRequest('olive', 'id-olive'), before);
    handlerFor('get', '/')(oidcRequest('olive-renamed', 'id-olive'), after);

    expect(listedKeyIds(before)).toEqual([minted.keyId]);
    expect(listedKeyIds(after)).toEqual([minted.keyId]);
  });

  test('a different subject that later gets the same username sees none of them', () => {
    mintAsOidc('olive', 'id-olive');
    const res = createMockResponse();

    handlerFor('get', '/')(oidcRequest('olive', 'id-reused'), res);

    expect(bodyOf(res).data).toStrictEqual([]);
    expect(bodyOf(res).total).toBe(0);
  });

  test('a local user with the same name sees none of them, and the identity sees no local key', () => {
    mintAsOidc('olive', 'id-olive');
    mintFor('olive', ['read'], 'local-olive');
    const local = createMockResponse();
    const oidc = createMockResponse();

    handlerFor('get', '/')(roleRequest('operator', 'olive'), local);
    handlerFor('get', '/')(oidcRequest('olive', 'id-olive'), oidc);

    expect(bodyOf(local).total).toBe(1);
    expect(apiKeyStore.findApiKeyById(listedKeyIds(local)[0])?.createdBy).toBe('user:olive');
    expect(bodyOf(oidc).total).toBe(1);
    expect(apiKeyStore.findApiKeyById(listedKeyIds(oidc)[0])?.createdBy).toBe('user:oidc:id-olive');
  });

  test('revokes the identity own chain after a rename, children included', () => {
    const minted = mintAsOidc('olive', 'id-olive');
    const child = apiKeyStore.createApiKey({
      name: 'child',
      scopes: ['read'],
      createdBy: { kind: 'api-key', keyId: minted.keyId as string },
    });
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      oidcRequest('olive-renamed', 'id-olive', { params: { keyId: child.record.keyId } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(apiKeyStore.findApiKeyById(child.record.keyId)?.revokedAt).not.toBeNull();
  });

  test('a reused username cannot revoke them: 404, and the key stays live', () => {
    const minted = mintAsOidc('olive', 'id-olive');
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      oidcRequest('olive', 'id-reused', { params: { keyId: minted.keyId } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(apiKeyStore.findApiKeyById(minted.keyId as string)?.revokedAt).toBeNull();
  });

  test('a local user who shares the name cannot revoke them either', () => {
    const minted = mintAsOidc('olive', 'id-olive');
    const res = createMockResponse();

    handlerFor('delete', '/:keyId')(
      roleRequest('operator', 'olive', { params: { keyId: minted.keyId } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(apiKeyStore.findApiKeyById(minted.keyId as string)?.revokedAt).toBeNull();
  });
});
