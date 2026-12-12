const { mockHasEnrolledUsername } = vi.hoisted(() => ({ mockHasEnrolledUsername: vi.fn() }));

vi.mock('../store/totp.js', () => ({
  getSubjectVersion: vi.fn(() => 0),
  getFactorBySubject: vi.fn(),
  getSessionsNotBefore: vi.fn(() => 0),
  hasEnrolledUsername: mockHasEnrolledUsername,
}));

vi.mock('../api/session-streams.js', () => ({ closeStreamsForRevokedSessions: vi.fn() }));

vi.mock('../log/index.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import { deriveSubjectId } from '../api/totp-identity.js';
import {
  destroyOtherOidcSessions,
  destroyOtherSubjectSessions,
  enforceConcurrentSessionLimit,
} from './session-limit.js';

type Done = (error: unknown, sessions?: unknown) => void;

const oidcUser = (username = 'john') => JSON.stringify({ v: 2, kind: 'oidc', username });
const legacyUser = (username = 'john') => JSON.stringify({ username });

function storeOf(sessions: unknown) {
  return {
    all: vi.fn((done: Done) => done(null, sessions)),
    destroy: vi.fn((_sid: string, done: (error?: unknown) => void) => done()),
  };
}

function enforce(
  sessionStore: ReturnType<typeof storeOf> | Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return enforceConcurrentSessionLimit({
    username: 'john',
    maxConcurrentSessions: 2,
    currentSessionId: 'new',
    sessionStore,
    ...overrides,
  } as never);
}

beforeEach(() => {
  mockHasEnrolledUsername.mockReset();
  mockHasEnrolledUsername.mockReturnValue(false);
});

describe('cookie timestamps', () => {
  test('a Date expiry orders sessions by time, not by session id', async () => {
    const store = storeOf({
      'a-newer': {
        passport: { user: oidcUser() },
        cookie: { expires: new Date('2026-01-05T00:00:00.000Z') },
      },
      'b-older': {
        passport: { user: oidcUser() },
        cookie: { expires: new Date('2026-01-01T00:00:00.000Z') },
      },
    });

    await expect(enforce(store)).resolves.toBe(1);
    expect(store.destroy).toHaveBeenCalledTimes(1);
    expect(store.destroy).toHaveBeenCalledWith('b-older', expect.any(Function));
  });

  test('a null cookie sorts as oldest instead of throwing', async () => {
    const store = storeOf({
      'null-passport': { passport: null, cookie: { expires: '2026-01-09T00:00:00.000Z' } },
      'null-cookie': { passport: { user: oidcUser() }, cookie: null },
      ok: { passport: { user: oidcUser() }, cookie: { expires: '2026-01-02T00:00:00.000Z' } },
    });

    await expect(enforce(store)).resolves.toBe(1);
    expect(store.destroy).toHaveBeenCalledWith('null-cookie', expect.any(Function));
  });

  test('a function cookie is not read for its expiry', async () => {
    const store = storeOf({
      'x-fn-cookie': {
        passport: { user: oidcUser() },
        cookie: Object.assign(() => undefined, { expires: new Date(5_000_000) }),
      },
      'y-real': { passport: { user: oidcUser() }, cookie: { expires: new Date(3_000_000) } },
    });

    await expect(enforce(store)).resolves.toBe(1);
    expect(store.destroy).toHaveBeenCalledWith('x-fn-cookie', expect.any(Function));
  });
});

describe('what counts as a stored session', () => {
  test('a function with a passport is not a session', async () => {
    const store = storeOf({
      'fn-session': Object.assign(() => undefined, { passport: { user: oidcUser() } }),
      'fn-passport': {
        passport: Object.assign(() => undefined, { user: oidcUser() }),
      },
      real: { passport: { user: oidcUser() } },
    });

    await expect(enforce(store)).resolves.toBe(0);
    expect(store.destroy).not.toHaveBeenCalled();
  });

  test('a session wrapper that is not an object does not hide the record around it', async () => {
    const store = storeOf({
      'text-session': {
        session: 'text',
        passport: { user: oidcUser() },
        cookie: { expires: '2026-01-01T00:00:00.000Z' },
      },
      'null-session': {
        session: null,
        passport: { user: oidcUser() },
        cookie: { expires: '2026-01-02T00:00:00.000Z' },
      },
    });

    await expect(enforce(store)).resolves.toBe(1);
    expect(store.destroy).toHaveBeenCalledWith('text-session', expect.any(Function));
  });

  test('array entries need a string sid and use their own session payload only', async () => {
    const store = storeOf([
      {
        sid: 'v1',
        session: {
          passport: { user: oidcUser() },
          cookie: { expires: '2026-01-01T00:00:00.000Z' },
        },
      },
      {
        sid: 'v2',
        passport: { user: oidcUser() },
        cookie: { expires: '2026-01-02T00:00:00.000Z' },
      },
      { session: { passport: { user: oidcUser() } } },
      { sid: 42, session: { passport: { user: oidcUser() } } },
      { sid: 'own-null', session: null, passport: { user: oidcUser() } },
      Object.assign(() => undefined, {
        sid: 'fn-entry',
        session: { passport: { user: oidcUser() } },
      }),
      'not-an-entry',
      null,
    ]);

    await expect(enforce(store)).resolves.toBe(1);
    expect(store.destroy).toHaveBeenCalledTimes(1);
    expect(store.destroy).toHaveBeenCalledWith('v1', expect.any(Function));
  });

  test('a session whose user is stored as an object still counts as valid', async () => {
    const store = storeOf({
      s1: {
        passport: { user: { v: 2, kind: 'oidc', username: 'john' } },
        cookie: { expires: '2026-01-01T00:00:00.000Z' },
      },
      s2: {
        passport: { user: { v: 2, kind: 'oidc', username: 'john' } },
        cookie: { expires: '2026-01-02T00:00:00.000Z' },
      },
    });

    await expect(enforce(store)).resolves.toBe(1);
    expect(store.destroy).toHaveBeenCalledWith('s1', expect.any(Function));
  });
});

describe('a row the store hands back as the string "null"', () => {
  test('counts as an ended session instead of failing the login', async () => {
    const store = {
      ...storeOf({ s1: { passport: { user: oidcUser() } } }),
      get: vi.fn((_sid: string, done: Done) => done(null, 'null')),
    };

    await expect(enforce(store, { maxConcurrentSessions: 1 })).resolves.toBe(0);
    expect(store.destroy).not.toHaveBeenCalled();
  });
});

describe('index loading', () => {
  test('a failed read is not remembered, the next login reads the store again', async () => {
    let calls = 0;
    const store = {
      all: vi.fn((done: Done) => {
        calls += 1;
        if (calls === 1) {
          done(new Error('store down'));
          return;
        }
        done(null, {});
      }),
      destroy: vi.fn((_sid: string, done: (error?: unknown) => void) => done()),
    };

    await expect(enforce(store)).rejects.toThrow('store down');
    await expect(enforce(store)).resolves.toBe(0);
    expect(store.all).toHaveBeenCalledTimes(2);
  });
});

describe('guards on enforceConcurrentSessionLimit', () => {
  test('a store with no destroy is never read', async () => {
    const store = { all: vi.fn((done: Done) => done(null, {})) };

    await expect(enforce(store)).resolves.toBe(0);
    expect(store.all).not.toHaveBeenCalled();
  });

  test('a store with no all and no cached index records nothing for later calls', async () => {
    const store = {
      destroy: vi.fn((_sid: string, done: (error?: unknown) => void) => done()),
      get: vi.fn((_sid: string, done: Done) =>
        done(null, { passport: { user: oidcUser() }, cookie: {} }),
      ),
    };

    await expect(enforce(store, { currentSessionId: 'a', maxConcurrentSessions: 1 })).resolves.toBe(
      0,
    );
    await expect(enforce(store, { currentSessionId: 'b', maxConcurrentSessions: 1 })).resolves.toBe(
      0,
    );
    expect(store.destroy).not.toHaveBeenCalled();
  });

  test('a username that is not a string or is only whitespace is refused', async () => {
    const store = storeOf({});

    await expect(enforce(store, { username: undefined })).resolves.toBe(0);
    await expect(enforce(store, { username: 42 })).resolves.toBe(0);
    expect(store.all).not.toHaveBeenCalled();

    await expect(enforce(store, { username: '   ', currentSessionId: 'one' })).resolves.toBe(0);
    await expect(
      enforce(store, { username: '   ', currentSessionId: 'two', maxConcurrentSessions: 1 }),
    ).resolves.toBe(0);
    expect(store.destroy).not.toHaveBeenCalled();
  });

  test.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
  ])('a %s limit destroys nothing', async (_label, maxConcurrentSessions) => {
    const store = storeOf({
      a: { passport: { user: oidcUser() }, cookie: { expires: '2026-01-01T00:00:00.000Z' } },
      b: { passport: { user: oidcUser() }, cookie: { expires: '2026-01-02T00:00:00.000Z' } },
    });

    await expect(enforce(store, { maxConcurrentSessions })).resolves.toBe(0);
    expect(store.destroy).not.toHaveBeenCalled();
  });

  test('a login without a session id is not recorded as a session', async () => {
    const store = storeOf({});

    await expect(
      enforce(store, { currentSessionId: undefined, maxConcurrentSessions: 1 }),
    ).resolves.toBe(0);
    await expect(enforce(store, { currentSessionId: 'b', maxConcurrentSessions: 1 })).resolves.toBe(
      0,
    );
    expect(store.destroy).not.toHaveBeenCalled();
  });

  test('a username with padding is matched by its trimmed form', async () => {
    const store = storeOf({
      a: { passport: { user: oidcUser() }, cookie: { expires: '2026-01-01T00:00:00.000Z' } },
      b: { passport: { user: oidcUser() }, cookie: { expires: '2026-01-02T00:00:00.000Z' } },
    });

    await expect(enforce(store, { username: ' john ' })).resolves.toBe(1);
    expect(store.destroy).toHaveBeenCalledWith('a', expect.any(Function));
  });
});

describe('destroyOtherSubjectSessions and a username index built earlier', () => {
  test('a legacy session it destroyed no longer holds a slot', async () => {
    const stored: Record<string, unknown> = {
      a: { passport: { user: legacyUser() } },
      b: { passport: { user: legacyUser() } },
    };
    const store = {
      all: vi.fn((done: Done) => done(null, stored)),
      destroy: vi.fn((sid: string, done: (error?: unknown) => void) => {
        delete stored[sid];
        done();
      }),
    };
    await enforce(store, { maxConcurrentSessions: 5, currentSessionId: 'b' });

    await expect(
      destroyOtherSubjectSessions({
        subjectId: deriveSubjectId('basic.default', 'john'),
        username: 'john',
        sessionStore: store,
        currentSessionId: 'b',
      }),
    ).resolves.toBe(1);
    await expect(enforce(store, { maxConcurrentSessions: 1, currentSessionId: 'b' })).resolves.toBe(
      0,
    );
    expect(store.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('destroyOtherOidcSessions', () => {
  test('a local session that shares the provider id is not an OIDC session', async () => {
    const local = JSON.stringify({
      v: 2,
      kind: 'local',
      username: 'john',
      subjectId: deriveSubjectId('basic.default', 'john'),
      providerId: 'basic.default',
      assurance: 'password',
      factorVersion: 0,
      issuedAt: 1_000,
    });
    const store = storeOf({
      current: { passport: { user: oidcUser() } },
      'local-same-provider': { passport: { user: local } },
      'oidc-other': {
        passport: {
          user: JSON.stringify({ v: 2, kind: 'oidc', username: 'john', providerId: 'oidc.idp' }),
        },
      },
    });

    await expect(
      destroyOtherOidcSessions({
        username: 'john',
        providerId: 'basic.default',
        sessionStore: store,
        currentSessionId: 'current',
      }),
    ).resolves.toBe(0);
    expect(store.destroy).not.toHaveBeenCalled();
  });
});

describe('revocation against a store that cannot destroy sessions', () => {
  const HUNG = Symbol('hung');
  const settleOrHang = <T>(promise: Promise<T>) =>
    Promise.race([
      promise.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      ),
      new Promise<typeof HUNG>((resolve) => setTimeout(() => resolve(HUNG), 200)),
    ]);

  const storeWithoutDestroy = () => ({
    all: vi.fn((done: Done) =>
      done(null, {
        other: {
          passport: {
            user: JSON.stringify({ v: 2, kind: 'oidc', username: 'john', providerId: 'oidc.idp' }),
          },
        },
        legacy: { passport: { user: JSON.stringify({ username: 'john' }) } },
      }),
    ),
  });

  test('destroyOtherSubjectSessions rejects instead of never settling', async () => {
    const outcome = await settleOrHang(
      destroyOtherSubjectSessions({
        subjectId: deriveSubjectId('basic.default', 'john'),
        username: 'john',
        sessionStore: storeWithoutDestroy(),
        currentSessionId: 'current',
      }),
    );

    expect(outcome).not.toBe(HUNG);
    expect((outcome as { error?: Error }).error?.message).toBe(
      'session store does not support destroy',
    );
  });

  test('destroyOtherOidcSessions rejects instead of never settling', async () => {
    const outcome = await settleOrHang(
      destroyOtherOidcSessions({
        username: 'john',
        providerId: 'oidc.idp',
        sessionStore: storeWithoutDestroy(),
        currentSessionId: 'current',
      }),
    );

    expect(outcome).not.toBe(HUNG);
    expect((outcome as { error?: Error }).error?.message).toBe(
      'session store does not support destroy',
    );
  });

  test('with nothing to revoke a store without destroy is not an error', async () => {
    const store = { all: vi.fn((done: Done) => done(null, {})) };
    await expect(
      destroyOtherOidcSessions({
        username: 'john',
        providerId: 'oidc.idp',
        sessionStore: store,
        currentSessionId: 'current',
      }),
    ).resolves.toBe(0);
  });

  test('the login limiter still skips a store without destroy', async () => {
    await expect(enforce(storeWithoutDestroy())).resolves.toBe(0);
  });
});
