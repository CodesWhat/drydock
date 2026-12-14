import type { Database } from '../store/db/driver.js';
import * as oidcIdentity from '../store/oidc-identity.js';
import * as uiPreferences from '../store/ui-preferences.js';
import { createMockResponse } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const { router } = vi.hoisted(() => ({
  router: { use: vi.fn(), get: vi.fn(), patch: vi.fn() },
}));

vi.mock('express', () => ({ default: { Router: vi.fn(() => router) } }));
vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache') }));
vi.mock('./sse', () => ({ broadcastPreferencesUpdated: vi.fn() }));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
  },
}));

import * as preferencesRouter from './preferences.js';

const ISSUER = 'https://idp.example.com';

let db: Database;

function handler(method: 'get' | 'patch') {
  preferencesRouter.init();
  return router[method].mock.calls.find((call) => call[0] === '/')![1];
}

function oidcPrincipal(username: string) {
  return { kind: 'oidc', username };
}

function get(principal: unknown) {
  const res = createMockResponse();
  handler('get')({ principal }, res);
  return res;
}

function patch(principal: unknown, preferences: Record<string, unknown>, revision?: number) {
  const res = createMockResponse();
  handler('patch')(
    {
      principal,
      body: {
        apiVersion: 1,
        schemaVersion: 11,
        preferences,
        ...(revision === undefined ? {} : { revision }),
      },
    },
    res,
  );
  return res;
}

function seedLegacy(username: string, theme: string) {
  db.prepare(
    `INSERT INTO ui_preferences (username, schema_version, preferences, updated_at, revision)
     VALUES (?, 11, ?, '2026-07-11T12:00:00.000Z', 4)`,
  ).run(username, JSON.stringify({ theme }));
}

function link(subject: string, username: string) {
  const identity = oidcIdentity.linkOidcIdentity({ issuer: ISSUER, subject, username });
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

describe('preferences through the OIDC identity', () => {
  it('reads the document a first login inherited from the legacy username row', () => {
    seedLegacy('alice@example.com', 'dark');
    link('sub-a', 'alice@example.com');

    const res = get(oidcPrincipal('alice@example.com'));

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'alice@example.com',
        preferences: { theme: 'dark' },
        revision: 4,
      }),
    );
  });

  it('writes under the identity key and leaves username-keyed rows alone', () => {
    seedLegacy('local-admin', 'light');
    const identity = link('sub-a', 'alice@example.com');

    const res = patch(oidcPrincipal('alice@example.com'), { theme: 'dark' });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'alice@example.com', revision: 1 }),
    );
    expect(
      uiPreferences.getPreferences(oidcIdentity.preferencesKeyFor(identity))?.preferences,
    ).toEqual({
      theme: 'dark',
    });
    expect(uiPreferences.getPreferences('alice@example.com')).toBeNull();
    expect(uiPreferences.getPreferences('local-admin')?.preferences).toEqual({ theme: 'light' });
  });

  it('keeps the document when the username changes at the IdP', () => {
    seedLegacy('alice@example.com', 'dark');
    link('sub-a', 'alice@example.com');
    patch(oidcPrincipal('alice@example.com'), { theme: 'solarized' });

    link('sub-a', 'alice@new.example.com');
    const res = get(oidcPrincipal('alice@new.example.com'));

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'alice@new.example.com',
        preferences: { theme: 'solarized' },
        revision: 5,
      }),
    );
  });

  it('gives a different subject that reuses the username an empty document', () => {
    seedLegacy('alice@example.com', 'dark');
    const original = link('sub-a', 'alice@example.com');
    link('sub-b', 'alice@example.com');

    const read = get(oidcPrincipal('alice@example.com'));
    expect(read.json).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: null, revision: 0 }),
    );

    patch(oidcPrincipal('alice@example.com'), { theme: 'new-owner' });
    expect(
      uiPreferences.getPreferences(oidcIdentity.preferencesKeyFor(original))?.preferences,
    ).toEqual({ theme: 'dark' });
  });

  it('reports the identity document revision on a stale write', () => {
    seedLegacy('alice@example.com', 'dark');
    link('sub-a', 'alice@example.com');

    const res = patch(oidcPrincipal('alice@example.com'), { theme: 'x' }, 1);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      code: 'stale-revision',
      error: 'PREFERENCES_REVISION_STALE',
      currentRevision: 4,
    });
  });

  it('resolves a stored OIDC session the same way', () => {
    seedLegacy('alice@example.com', 'dark');
    link('sub-a', 'alice@example.com');

    const res = get({
      kind: 'session',
      username: 'alice@example.com',
      identity: { type: 'oidc', providerId: 'oidc.default' },
    });

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: { theme: 'dark' } }),
    );
  });

  it('falls back to the username row until a login has linked the user', () => {
    seedLegacy('alice@example.com', 'dark');

    const res = get(oidcPrincipal('alice@example.com'));

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: { theme: 'dark' } }),
    );
  });
});

describe('preferences by the identity id on the session or token', () => {
  const sessionOf = (username: string, identityId?: string) => ({
    kind: 'session',
    username,
    identity: {
      type: 'oidc',
      providerId: 'oidc.default',
      ...(identityId === undefined ? {} : { identityId }),
    },
  });

  it('resolves a session by its identity id', () => {
    seedLegacy('alice@example.com', 'dark');
    const identity = link('sub-a', 'alice@example.com');

    const res = get(sessionOf('alice@example.com', identity.id));

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: { theme: 'dark' }, revision: 4 }),
    );
  });

  it('resolves a bearer principal by its identity id', () => {
    seedLegacy('alice@example.com', 'dark');
    const identity = link('sub-a', 'alice@example.com');

    const res = get({ kind: 'oidc', username: 'alice@example.com', identityId: identity.id });

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: { theme: 'dark' } }),
    );
  });

  it('keeps a session on its own identity after the name was reassigned to another subject', () => {
    seedLegacy('alice@example.com', 'dark');
    const original = link('sub-a', 'alice@example.com');
    const namesake = link('sub-b', 'alice@example.com');
    uiPreferences.replacePreferences(oidcIdentity.preferencesKeyFor(namesake), 11, {
      theme: 'namesake',
    });
    // The old subject's session still names alice@example.com, but the name now
    // belongs to sub-b. Resolving by name would hand it sub-b's document.
    expect(oidcIdentity.findOidcIdentityByUsername('alice@example.com')?.id).toBe(namesake.id);

    const read = get(sessionOf('alice@example.com', original.id));
    expect(read.json).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'alice@example.com', preferences: { theme: 'dark' } }),
    );

    patch(sessionOf('alice@example.com', original.id), { theme: 'still-mine' });
    expect(
      uiPreferences.getPreferences(oidcIdentity.preferencesKeyFor(original))?.preferences,
    ).toEqual({ theme: 'still-mine' });
    expect(
      uiPreferences.getPreferences(oidcIdentity.preferencesKeyFor(namesake))?.preferences,
    ).toEqual({ theme: 'namesake' });
  });

  it('keeps a session on its identity through a rename its token has not seen yet', () => {
    seedLegacy('alice@example.com', 'dark');
    const identity = link('sub-a', 'alice@example.com');
    link('sub-a', 'alice@new.example.com');

    const res = get(sessionOf('alice@example.com', identity.id));

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: { theme: 'dark' } }),
    );
  });

  it('looks a legacy session up by name when it carries no identity id', () => {
    seedLegacy('alice@example.com', 'dark');
    link('sub-a', 'alice@example.com');

    const res = get(sessionOf('alice@example.com'));

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: { theme: 'dark' } }),
    );
  });
});

describe('preferences for everyone else', () => {
  it.each([
    ['a basic login', { kind: 'basic', username: 'alice@example.com' }],
    [
      'a local session',
      {
        kind: 'session',
        username: 'alice@example.com',
        identity: { type: 'local', subject: 'local:alice@example.com' },
      },
    ],
    [
      'a legacy session with no recorded origin',
      { kind: 'session', username: 'alice@example.com' },
    ],
  ])(
    'keeps %s on the plain username key even when an OIDC identity holds that name',
    (_name, principal) => {
      const identity = link('sub-a', 'alice@example.com');
      seedLegacy('alice@example.com', 'local-theme');
      uiPreferences.replacePreferences(oidcIdentity.preferencesKeyFor(identity), 11, {
        theme: 'oidc-theme',
      });

      const res = get(principal);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ preferences: { theme: 'local-theme' } }),
      );
    },
  );
});
