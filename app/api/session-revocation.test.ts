const mocks = vi.hoisted(() => ({
  getState: vi.fn(),
  destroySubject: vi.fn(),
  destroyOidc: vi.fn(),
  replaceSession: vi.fn(),
  recordAudit: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock('../registry/index.js', () => ({ getState: mocks.getState }));
vi.mock('../util/session-limit.js', () => ({
  destroyOtherSubjectSessions: mocks.destroySubject,
  destroyOtherOidcSessions: mocks.destroyOidc,
}));
vi.mock('./totp-session.js', () => ({ replaceSessionAfterFactorChange: mocks.replaceSession }));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: mocks.recordAudit }));
vi.mock('../log/index.js', () => {
  const logger = {
    error: mocks.logError,
    warn: mocks.logWarn,
    info: vi.fn(),
    debug: vi.fn(),
    child: () => logger,
  };
  return { default: logger };
});

import * as fingerprints from '../store/credential-fingerprint.js';
import type { Database } from '../store/db/driver.js';
import * as totp from '../store/totp.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { AuthRequest } from './auth-types.js';
import { deriveSubjectId } from './local-subject.js';
import { reconcileBasicCredentialFingerprints, revokeOtherSessions } from './session-revocation.js';

const PROVIDER_ID = 'basic.admin';
const SUBJECT = deriveSubjectId(PROVIDER_ID, 'alice');
const store = {} as never;

function basicProvider(user: string, hash: string, id = PROVIDER_ID) {
  return { type: 'basic', getId: () => id, configuration: { user, hash } };
}

function setProviders(...providers: unknown[]) {
  mocks.getState.mockReturnValue({
    authentication: Object.fromEntries(providers.map((p, i) => [`p${i}`, p])),
  });
}

describe('reconcileBasicCredentialFingerprints', () => {
  let db: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMigratedMemoryDatabase();
    totp.createCollections(db);
    fingerprints.createCollections(db);
    mocks.destroySubject.mockResolvedValue(2);
  });

  afterEach(() => {
    db.close();
  });

  test('records the fingerprint on a first start and revokes nothing', async () => {
    setProviders(basicProvider('alice', 'hash-1'));
    await reconcileBasicCredentialFingerprints(store);

    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBe(
      fingerprints.computeCredentialFingerprint('hash-1'),
    );
    expect(totp.getSessionsNotBefore(SUBJECT)).toBe(0);
    expect(mocks.destroySubject).not.toHaveBeenCalled();
    expect(mocks.recordAudit).not.toHaveBeenCalled();
  });

  test('does nothing when the hash is unchanged', async () => {
    setProviders(basicProvider('alice', 'hash-1'));
    await reconcileBasicCredentialFingerprints(store);
    await reconcileBasicCredentialFingerprints(store);

    expect(totp.getSessionsNotBefore(SUBJECT)).toBe(0);
    expect(mocks.destroySubject).not.toHaveBeenCalled();
  });

  test('a changed hash bumps the marker, destroys sessions, audits and stores the new fingerprint', async () => {
    setProviders(basicProvider('alice', 'hash-1'));
    await reconcileBasicCredentialFingerprints(store);

    const before = Date.now();
    setProviders(basicProvider('alice', 'hash-2'));
    await reconcileBasicCredentialFingerprints(store);

    expect(totp.getSessionsNotBefore(SUBJECT)).toBeGreaterThanOrEqual(before);
    expect(mocks.destroySubject).toHaveBeenCalledWith({
      subjectId: SUBJECT,
      username: 'alice',
      sessionStore: store,
      currentSessionId: undefined,
    });
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth-sessions-revoked',
        status: 'info',
        containerName: 'authentication',
        details: 'reason=password-changed; user=alice; sessions=2',
      }),
    );
    expect(mocks.recordAudit.mock.calls[0][0]).not.toHaveProperty('actor');
    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBe(
      fingerprints.computeCredentialFingerprint('hash-2'),
    );
  });

  test('writes the marker before the first await so no request races it', () => {
    setProviders(basicProvider('alice', 'hash-1'));
    fingerprints.setCredentialFingerprint(
      SUBJECT,
      fingerprints.computeCredentialFingerprint('old'),
    );
    mocks.destroySubject.mockReturnValue(new Promise(() => undefined));

    void reconcileBasicCredentialFingerprints(store);

    expect(totp.getSessionsNotBefore(SUBJECT)).toBeGreaterThan(0);
  });

  test('still revokes and finishes when deleting rows fails', async () => {
    fingerprints.setCredentialFingerprint(
      SUBJECT,
      fingerprints.computeCredentialFingerprint('old'),
    );
    mocks.destroySubject.mockRejectedValue(new Error('disk'));
    setProviders(basicProvider('alice', 'hash-2'));
    await reconcileBasicCredentialFingerprints(store);

    expect(totp.getSessionsNotBefore(SUBJECT)).toBeGreaterThan(0);
    expect(mocks.logWarn).toHaveBeenCalled();
    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBe(
      fingerprints.computeCredentialFingerprint('hash-2'),
    );
  });

  test('keeps the old fingerprint when the marker write throws, so the next start retries', async () => {
    fingerprints.setCredentialFingerprint(
      SUBJECT,
      fingerprints.computeCredentialFingerprint('old'),
    );
    db.exec('DROP TABLE totp_subject_versions');
    setProviders(basicProvider('alice', 'hash-2'));
    await reconcileBasicCredentialFingerprints(store);

    expect(mocks.logError).toHaveBeenCalled();
    expect(mocks.destroySubject).not.toHaveBeenCalled();
    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBe(
      fingerprints.computeCredentialFingerprint('old'),
    );
  });

  test('logs and still ends the sessions when the new fingerprint cannot be recorded', async () => {
    fingerprints.setCredentialFingerprint(
      SUBJECT,
      fingerprints.computeCredentialFingerprint('old'),
    );
    const write = vi.spyOn(fingerprints, 'setCredentialFingerprint').mockImplementation(() => {
      throw new Error('read-only');
    });
    setProviders(basicProvider('alice', 'hash-2'));
    await reconcileBasicCredentialFingerprints(store);
    write.mockRestore();

    expect(totp.getSessionsNotBefore(SUBJECT)).toBeGreaterThan(0);
    expect(mocks.recordAudit).toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith(expect.stringContaining('read-only'));
    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBe(
      fingerprints.computeCredentialFingerprint('old'),
    );
  });

  test('a failing audit write is logged and does not stop the reconcile', async () => {
    fingerprints.setCredentialFingerprint(
      SUBJECT,
      fingerprints.computeCredentialFingerprint('old'),
    );
    mocks.recordAudit.mockImplementationOnce(() => {
      throw new Error('audit down');
    });
    setProviders(basicProvider('alice', 'hash-2'));
    await reconcileBasicCredentialFingerprints(store);

    expect(mocks.logWarn).toHaveBeenCalledWith(expect.stringContaining('audit down'));
    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBe(
      fingerprints.computeCredentialFingerprint('hash-2'),
    );
  });

  test('rejects instead of throwing when the registry cannot be read', async () => {
    mocks.getState.mockImplementation(() => {
      throw new Error('registry gone');
    });
    await expect(reconcileBasicCredentialFingerprints(store)).rejects.toThrow('registry gone');
  });

  test('never prunes the fingerprint of an account that is no longer configured', async () => {
    setProviders(basicProvider('alice', 'hash-1'));
    await reconcileBasicCredentialFingerprints(store);
    setProviders(basicProvider('bob', 'other', 'basic.bob'));
    await reconcileBasicCredentialFingerprints(store);
    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBeDefined();

    setProviders(basicProvider('alice', 'hash-changed'));
    await reconcileBasicCredentialFingerprints(store);
    expect(totp.getSessionsNotBefore(SUBJECT)).toBeGreaterThan(0);
  });

  test('ignores providers that are not Basic or lack a user and hash', async () => {
    setProviders(
      { type: 'oidc', getId: () => 'oidc.x', configuration: {} },
      { type: 'basic', getId: () => 'basic.y', configuration: {} },
    );
    await expect(reconcileBasicCredentialFingerprints(store)).resolves.toBeUndefined();
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  test('skips another provider type that happens to carry a user and hash', async () => {
    setProviders({ ...basicProvider('alice', 'hash-1'), type: 'ldap' });
    await reconcileBasicCredentialFingerprints(store);

    expect(fingerprints.getCredentialFingerprint(SUBJECT)).toBeUndefined();
  });

  test('skips a Basic provider with no configuration', async () => {
    setProviders({ type: 'basic', getId: () => PROVIDER_ID });

    await expect(reconcileBasicCredentialFingerprints(store)).resolves.toBeUndefined();
  });

  test('logs and moves on when the fingerprint store is unavailable', async () => {
    db.close();
    fingerprints.createCollections(undefined as unknown as Database);
    setProviders(basicProvider('alice', 'hash-1'));
    await reconcileBasicCredentialFingerprints(store);
    expect(mocks.logError).toHaveBeenCalled();
    db = createMigratedMemoryDatabase();
  });
});

function makeRes() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    set: vi.fn(),
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  };
  return res;
}

function makeReq(principal: unknown, extra: Record<string, unknown> = {}): AuthRequest {
  return { principal, sessionStore: {}, sessionID: 'sid-1', ...extra } as unknown as AuthRequest;
}

const localSession = {
  kind: 'session',
  username: 'alice',
  identity: {
    type: 'local',
    subjectId: SUBJECT,
    providerId: PROVIDER_ID,
    assurance: 'totp',
    factorVersion: 3,
    issuedAt: 10,
  },
} as const;

describe('revokeOtherSessions', () => {
  let db: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMigratedMemoryDatabase();
    totp.createCollections(db);
  });

  afterEach(() => {
    db.close();
  });

  test('refuses an anonymous caller with 400', async () => {
    const res = makeRes();
    await revokeOtherSessions(makeReq({ kind: 'anonymous', username: 'anonymous' }), res as never);
    expect(res.statusCode).toBe(400);
    const none = makeRes();
    await revokeOtherSessions(makeReq(undefined), none as never);
    expect(none.statusCode).toBe(400);
  });

  test.each([
    ['an API key', { kind: 'api-key', username: 'k', keyId: 'a', scopes: [], parentKeyId: null }],
    [
      'a Basic header',
      { kind: 'basic', username: 'alice', identity: { ...localSession.identity } },
    ],
    ['a legacy session', { kind: 'session', username: 'alice' }],
  ])('refuses %s with 403', async (_label, principal) => {
    const res = makeRes();
    await revokeOtherSessions(makeReq(principal), res as never);
    expect(res.statusCode).toBe(403);
    expect(mocks.replaceSession).not.toHaveBeenCalled();
  });

  test('a local session writes the marker, keeps the caller and reports the count', async () => {
    mocks.destroySubject.mockResolvedValue(3);
    mocks.replaceSession.mockImplementation(
      async (_req: unknown, _principal: unknown, done: (n: number) => void) => {
        done(4);
        return true;
      },
    );
    const before = Date.now();
    const res = makeRes();
    await revokeOtherSessions(makeReq(localSession), res as never);

    expect(res.statusCode).toBe(200);
    // Three ended before the replace, one more the replace itself reported.
    expect(res.body).toEqual({ revoked: 7 });
    expect(mocks.destroySubject).toHaveBeenCalledWith({
      subjectId: SUBJECT,
      username: 'alice',
      sessionStore: {},
      currentSessionId: 'sid-1',
    });
    const marker = totp.getSessionsNotBefore(SUBJECT);
    expect(marker).toBeGreaterThanOrEqual(before);
    const principal = mocks.replaceSession.mock.calls[0][1];
    expect(principal).toMatchObject({
      kind: 'basic',
      username: 'alice',
      identity: {
        subjectId: SUBJECT,
        providerId: PROVIDER_ID,
        assurance: 'totp',
        factorVersion: 3,
        issuedAt: marker,
      },
    });
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth-sessions-revoked',
        status: 'success',
        actor: 'alice',
        details: 'reason=user-request; user=alice; sessions=7',
      }),
    );
  });

  test('answers 500 when the current session cannot be re-established', async () => {
    mocks.replaceSession.mockResolvedValue(false);
    const res = makeRes();
    mocks.destroySubject.mockResolvedValue(2);
    await revokeOtherSessions(makeReq(localSession), res as never);
    expect(res.statusCode).toBe(500);
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth-sessions-revoked',
        status: 'info',
        actor: 'alice',
        details: 'reason=user-request; user=alice; sessions=2; current-session-not-kept',
      }),
    );
  });

  test('a failed row delete before the replace is logged and the revocation carries on', async () => {
    mocks.destroySubject.mockRejectedValue(new Error('disk'));
    mocks.replaceSession.mockImplementation(
      async (_req: unknown, _principal: unknown, done: (n: number) => void) => {
        done(1);
        return true;
      },
    );
    const res = makeRes();
    await revokeOtherSessions(makeReq(localSession), res as never);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ revoked: 1 });
    expect(mocks.logWarn).toHaveBeenCalledWith(expect.stringContaining('disk'));
  });

  test('answers 500 when the marker cannot be written', async () => {
    db.exec('DROP TABLE totp_subject_versions');
    const res = makeRes();
    await revokeOtherSessions(makeReq(localSession), res as never);
    expect(res.statusCode).toBe(500);
    expect(mocks.replaceSession).not.toHaveBeenCalled();
  });

  test('an OIDC session destroys the other sessions of the same identity', async () => {
    mocks.destroyOidc.mockResolvedValue(1);
    const res = makeRes();
    await revokeOtherSessions(
      makeReq({
        kind: 'session',
        username: 'carol',
        identity: { type: 'oidc', providerId: 'oidc.idp' },
      }),
      res as never,
    );
    expect(mocks.destroyOidc).toHaveBeenCalledWith({
      username: 'carol',
      providerId: 'oidc.idp',
      sessionStore: {},
      currentSessionId: 'sid-1',
    });
    expect(res.body).toEqual({ revoked: 1 });
  });

  test('an OIDC session with a linked identity revokes by that identity, not its username', async () => {
    mocks.destroyOidc.mockResolvedValue(2);
    const res = makeRes();
    await revokeOtherSessions(
      makeReq({
        kind: 'session',
        username: 'carol',
        identity: { type: 'oidc', providerId: 'oidc.idp', identityId: 'id-1' },
      }),
      res as never,
    );
    expect(mocks.destroyOidc).toHaveBeenCalledWith({
      username: 'carol',
      identityId: 'id-1',
      providerId: 'oidc.idp',
      sessionStore: {},
      currentSessionId: 'sid-1',
    });
    expect(res.body).toEqual({ revoked: 2 });
  });

  test('an OIDC delete failure answers 500', async () => {
    mocks.destroyOidc.mockRejectedValue(new Error('locked'));
    const res = makeRes();
    await revokeOtherSessions(
      makeReq({ kind: 'session', username: 'carol', identity: { type: 'oidc' } }),
      res as never,
    );
    expect(res.statusCode).toBe(500);
    expect(mocks.recordAudit).not.toHaveBeenCalled();
  });

  test('an OIDC partial failure records the sessions already ended', async () => {
    mocks.destroyOidc.mockRejectedValue(Object.assign(new Error('locked'), { destroyed: 2 }));
    const res = makeRes();
    await revokeOtherSessions(
      makeReq({ kind: 'session', username: 'carol', identity: { type: 'oidc' } }),
      res as never,
    );
    expect(res.statusCode).toBe(500);
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'info',
        actor: 'carol',
        details: 'reason=user-request; user=carol; sessions=2; incomplete',
      }),
    );
  });

  test('a replace that throws after the marker still records the revocation', async () => {
    mocks.destroySubject.mockResolvedValue(3);
    mocks.replaceSession.mockRejectedValue(new Error('store gone'));
    const res = makeRes();
    await revokeOtherSessions(makeReq(localSession), res as never);
    expect(res.statusCode).toBe(500);
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'info',
        details: expect.stringContaining('incomplete'),
      }),
    );
  });

  test('answers 500 when there is no session store', async () => {
    const res = makeRes();
    await revokeOtherSessions(makeReq(localSession, { sessionStore: undefined }), res as never);
    expect(res.statusCode).toBe(500);
  });
});

describe('what revokeOtherSessions tells the client', () => {
  let db: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMigratedMemoryDatabase();
    totp.createCollections(db);
    mocks.destroySubject.mockResolvedValue(0);
    mocks.replaceSession.mockResolvedValue(true);
  });

  afterEach(() => {
    db.close();
  });

  async function revoke(principal: unknown, extra: Record<string, unknown> = {}) {
    const res = makeRes();
    await revokeOtherSessions(makeReq(principal, extra), res as never);
    return res;
  }

  test('400 when there is no session to keep', async () => {
    const res = await revoke(undefined);

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'There is no signed-in session to keep' });
  });

  test('403 when the caller is not a signed-in session', async () => {
    const res = await revoke({ kind: 'session', username: 'alice' });

    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({
      error: 'Signing out other sessions requires a signed-in session',
    });
  });

  test('500 with no session store, before anything is revoked', async () => {
    const res = await revoke(localSession, { sessionStore: undefined });

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'Unable to sign out other sessions' });
    expect(totp.getSessionsNotBefore(SUBJECT)).toBe(0);
    expect(mocks.replaceSession).not.toHaveBeenCalled();
    expect(mocks.recordAudit).not.toHaveBeenCalled();
  });

  test('500 asking the caller to sign in again when their session cannot be kept', async () => {
    mocks.replaceSession.mockResolvedValue(false);

    const res = await revoke(localSession);

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({
      error: 'Unable to refresh the current session; sign in again',
    });
  });

  test('a failure after the marker is audited even when no stored row was counted', async () => {
    mocks.replaceSession.mockRejectedValue(new Error('store gone'));

    const res = await revoke(localSession);

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'Unable to sign out other sessions' });
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details: 'reason=user-request; user=alice; sessions=0; incomplete',
      }),
    );
  });

  test('a successful answer is not cacheable', async () => {
    const res = await revoke(localSession);

    expect(res.statusCode).toBe(200);
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });
});
