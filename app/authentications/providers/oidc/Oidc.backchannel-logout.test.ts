/**
 * Back-channel logout over real HTTP: an express app with the real session
 * store and the provider's own routes, a local JWKS standing in for the
 * identity provider, and sessions written the way a login writes them.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import session from 'express-session';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ClientSecretPost, Configuration } from 'openid-client';

const { recordAuditEvent } = vi.hoisted(() => ({ recordAuditEvent: vi.fn() }));

vi.mock('../../../api/audit-events.js', () => ({ recordAuditEvent }));

import { SessionStore } from '../../../api/session-store.js';
import { trackSessionStream } from '../../../api/session-streams.js';
import { serializeSessionUser } from '../../../api/session-user.js';
import * as apiKeyStore from '../../../store/api-key.js';
import * as sessionModel from '../../../store/session.js';
import * as totpStore from '../../../store/totp.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import {
  BACKCHANNEL_LOGOUT_EVENT,
  LOGOUT_TOKEN_MAX_BODY_BYTES,
  LOGOUT_TOKEN_REPLAY_MAX_ENTRIES,
  LogoutTokenReplayCache,
} from './backchannel-logout.js';
import Oidc from './Oidc.js';

const ISSUER = 'https://idp.example.com';
const JWKS_URI = 'https://idp.example.com/jwks';
const CLIENT_ID = 'dd-client';
const CLIENT_SECRET = 'dd-client-secret-that-is-long-enough-for-hs256';
const FORM = 'application/x-www-form-urlencoded';

type Claims = Record<string, unknown>;

interface Harness {
  oidc: any;
  store: SessionStore;
  url: string;
}

let privateKey: CryptoKey;
let localJwks: ReturnType<typeof createLocalJWKSet>;
let counter = 0;
let harness: Harness;
const servers: http.Server[] = [];
const stores: SessionStore[] = [];
const untrack: Array<() => void> = [];

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  localJwks = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }],
  });
});

function createOidc(configurationOverrides: Record<string, unknown> = {}) {
  const oidc = new Oidc() as any;
  oidc.type = 'oidc';
  oidc.name = 'idp1';
  oidc.configuration = {
    discovery: `${ISSUER}/.well-known/openid-configuration`,
    clientid: CLIENT_ID,
    clientsecret: CLIENT_SECRET,
    redirect: false,
    timeout: 5000,
    ...configurationOverrides,
  };
  oidc.client = new Configuration(
    { issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, jwks_uri: JWKS_URI },
    CLIENT_ID,
    CLIENT_SECRET,
    ClientSecretPost(CLIENT_SECRET),
  );
  oidc.bearerJwks = { uri: JWKS_URI, getKey: localJwks };
  oidc.log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return oidc;
}

async function start(options: { withSession?: boolean; oidc?: any } = {}): Promise<Harness> {
  const store = new SessionStore({ ttlMs: 3_600_000 });
  stores.push(store);
  const oidc = options.oidc ?? createOidc();
  const app = express();
  if (options.withSession !== false) {
    app.use(
      session({
        name: 'dd.sid.test',
        secret: 'test-secret', // gitleaks:allow, a throwaway secret for a test-only session store
        resave: false,
        saveUninitialized: false,
        store,
      }),
    );
  }
  oidc.getAuthenticator(app);
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { oidc, store, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

beforeEach(async () => {
  recordAuditEvent.mockReset();
  counter = 0;
  const db = createMigratedMemoryDatabase();
  sessionModel.createCollections(db);
  totpStore.createCollections(db);
  apiKeyStore.createCollections(db);
  harness = await start();
});

afterEach(async () => {
  for (const stop of untrack.splice(0)) {
    stop();
  }
  for (const store of stores.splice(0)) {
    store.stop();
  }
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  vi.restoreAllMocks();
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

function claims(overrides: Claims = {}): Claims {
  counter += 1;
  const merged: Claims = {
    iss: ISSUER,
    aud: CLIENT_ID,
    iat: nowSeconds(),
    jti: `jti-${counter}`,
    events: { [BACKCHANNEL_LOGOUT_EVENT]: {} },
    sid: 'sid-alice',
    ...overrides,
  };
  return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined));
}

function signToken(payload: Claims, alg = 'RS256', key: CryptoKey | Uint8Array = privateKey) {
  return new SignJWT(payload as never).setProtectedHeader({ alg, kid: 'k1' }).sign(key);
}

function post(
  body: string,
  options: { path?: string; contentType?: string | null; target?: Harness } = {},
) {
  const headers: Record<string, string> = {};
  if (options.contentType !== null) {
    headers['Content-Type'] = options.contentType ?? FORM;
  }
  return fetch(
    `${(options.target ?? harness).url}${options.path ?? '/auth/oidc/idp1/backchannel-logout'}`,
    {
      method: 'POST',
      headers,
      body,
    },
  );
}

const form = (token: string) => new URLSearchParams({ logout_token: token }).toString();

async function createSession(
  sid: string,
  identity: { idpSid?: string; idpSub?: string; providerId?: string; username?: string } = {},
  target: Harness = harness,
) {
  const { username = 'alice@example.com', providerId = 'oidc.idp1', ...ids } = identity;
  await new Promise<void>((resolve, reject) => {
    target.store.set(
      sid,
      {
        cookie: { originalMaxAge: 60_000, expires: new Date(Date.now() + 60_000) },
        passport: {
          user: serializeSessionUser({ username, identity: { type: 'oidc', providerId, ...ids } }),
        },
      } as never,
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

async function createLegacySession(sid: string) {
  await new Promise<void>((resolve, reject) => {
    harness.store.set(
      sid,
      {
        cookie: { originalMaxAge: 60_000, expires: new Date(Date.now() + 60_000) },
        passport: { user: serializeSessionUser({ username: 'alice@example.com' }) },
      } as never,
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

function exists(sid: string, target: Harness = harness): Promise<boolean> {
  return new Promise((resolve, reject) => {
    target.store.get(sid, (error, stored) => (error ? reject(error) : resolve(Boolean(stored))));
  });
}

async function expectGenericRefusal(response: Response) {
  expect(response.status).toBe(400);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toBe('{"error":"invalid_request"}');
}

describe('POST /auth/oidc/<name>/backchannel-logout', () => {
  describe('ending sessions', () => {
    test('ends only the sessions with that provider session id', async () => {
      await createSession('s-alice-laptop', { idpSid: 'sid-alice', idpSub: 'sub-alice' });
      await createSession('s-alice-phone', { idpSid: 'sid-alice-phone', idpSub: 'sub-alice' });
      await createSession('s-bob', {
        idpSid: 'sid-bob',
        idpSub: 'sub-bob',
        username: 'bob@example.com',
      });
      await createSession('s-other-provider', {
        idpSid: 'sid-alice',
        idpSub: 'sub-alice',
        providerId: 'oidc.idp2',
      });
      await createLegacySession('s-legacy');

      const response = await post(form(await signToken(claims({ sid: 'sid-alice' }))));

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('');
      expect(await exists('s-alice-laptop')).toBe(false);
      expect(await exists('s-alice-phone')).toBe(true);
      expect(await exists('s-bob')).toBe(true);
      expect(await exists('s-other-provider')).toBe(true);
      expect(await exists('s-legacy')).toBe(true);
    });

    test('ends every session of the subject when the token has only a sub', async () => {
      await createSession('s-alice-laptop', { idpSid: 'sid-1', idpSub: 'sub-alice' });
      await createSession('s-alice-phone', { idpSid: 'sid-2', idpSub: 'sub-alice' });
      await createSession('s-bob', {
        idpSid: 'sid-3',
        idpSub: 'sub-bob',
        username: 'bob@example.com',
      });
      await createSession('s-other-provider', { idpSub: 'sub-alice', providerId: 'oidc.idp2' });
      await createLegacySession('s-legacy');

      const response = await post(
        form(await signToken(claims({ sid: undefined, sub: 'sub-alice' }))),
      );

      expect(response.status).toBe(200);
      expect(await exists('s-alice-laptop')).toBe(false);
      expect(await exists('s-alice-phone')).toBe(false);
      expect(await exists('s-bob')).toBe(true);
      expect(await exists('s-other-provider')).toBe(true);
      expect(await exists('s-legacy')).toBe(true);
    });

    test('goes by sid alone when the token carries both', async () => {
      await createSession('s-laptop', { idpSid: 'sid-1', idpSub: 'sub-alice' });
      await createSession('s-phone', { idpSid: 'sid-2', idpSub: 'sub-alice' });

      const response = await post(
        form(await signToken(claims({ sid: 'sid-1', sub: 'sub-alice' }))),
      );

      expect(response.status).toBe(200);
      expect(await exists('s-laptop')).toBe(false);
      expect(await exists('s-phone')).toBe(true);
    });

    test('closes the streams of the sessions it ends and leaves the others open', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice', idpSub: 'sub-alice' });
      await createSession('s-bob', { idpSid: 'sid-bob', username: 'bob@example.com' });
      const aliceStream = vi.fn();
      const bobStream = vi.fn();
      untrack.push(trackSessionStream('s-alice', aliceStream));
      untrack.push(trackSessionStream('s-bob', bobStream));

      const response = await post(form(await signToken(claims({ sid: 'sid-alice' }))));

      expect(response.status).toBe(200);
      expect(aliceStream).toHaveBeenCalledTimes(1);
      expect(bobStream).not.toHaveBeenCalled();
    });

    test('answers 200 for a valid token that matches no session', async () => {
      await createSession('s-bob', { idpSid: 'sid-bob', username: 'bob@example.com' });

      const response = await post(form(await signToken(claims({ sid: 'sid-nobody' }))));

      expect(response.status).toBe(200);
      expect(await exists('s-bob')).toBe(true);
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    test('audits how many sessions it ended, without naming the provider session', async () => {
      await createSession('s-alice-laptop', { idpSid: 'sid-1', idpSub: 'sub-alice' });
      await createSession('s-alice-phone', { idpSid: 'sid-2', idpSub: 'sub-alice' });

      await post(form(await signToken(claims({ sid: undefined, sub: 'sub-alice' }))));

      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
      expect(recordAuditEvent.mock.calls[0][0]).toMatchObject({
        action: 'auth-sessions-revoked',
        status: 'success',
        details: 'reason=idp-backchannel-logout; provider=idp1; sessions=2',
      });
    });

    test('still answers 200 when the audit entry cannot be written', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });
      recordAuditEvent.mockImplementationOnce(() => {
        throw new Error('audit store is down');
      });

      const response = await post(form(await signToken(claims())));

      expect(response.status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
      expect(harness.oidc.log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Unable to record the back-channel logout audit entry'),
      );
    });
  });

  describe('refusing a request', () => {
    test('refuses a token signed by another key, with the same generic body', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });
      const stranger = (await generateKeyPair('RS256')).privateKey;

      const response = await post(form(await signToken(claims(), 'RS256', stranger)));

      await expectGenericRefusal(response);
      expect(await exists('s-alice')).toBe(true);
    });

    test.each([
      ['a wrong issuer', () => claims({ iss: 'https://evil.example.com' })],
      ['a wrong audience', () => claims({ aud: 'someone-else' })],
      ['a missing iat', () => claims({ iat: undefined })],
      ['a future iat', () => claims({ iat: nowSeconds() + 3600 })],
      ['a too old iat', () => claims({ iat: nowSeconds() - 3600 })],
      ['an expired exp', () => claims({ iat: nowSeconds() - 120, exp: nowSeconds() - 100 })],
      ['a missing jti', () => claims({ jti: undefined })],
      ['missing events', () => claims({ events: undefined })],
      ['the wrong event', () => claims({ events: { 'http://schemas.openid.net/event/x': {} } })],
      [
        'an event that is not an object',
        () => claims({ events: { [BACKCHANNEL_LOGOUT_EVENT]: 'x' } }),
      ],
      ['neither sid nor sub', () => claims({ sid: undefined })],
      ['a nonce', () => claims({ nonce: 'abc' })],
    ])('refuses a token with %s', async (_name, build) => {
      await createSession('s-alice', { idpSid: 'sid-alice', idpSub: 'sub-alice' });

      await expectGenericRefusal(await post(form(await signToken(build()))));

      expect(await exists('s-alice')).toBe(true);
    });

    test('refuses alg none and another algorithm', async () => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      await expectGenericRefusal(
        await post(form(`${encode({ alg: 'none' })}.${encode(claims())}.`)),
      );
      const rs512 = (await generateKeyPair('RS512')).privateKey;
      await expectGenericRefusal(await post(form(await signToken(claims(), 'RS512', rs512))));
    });

    test('refuses a token it has seen before', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });
      const token = await signToken(claims());

      expect((await post(form(token))).status).toBe(200);
      expect(harness.oidc.logoutTokenReplayCache.size).toBe(1);
      await createSession('s-alice-again', { idpSid: 'sid-alice' });
      await expectGenericRefusal(await post(form(token)));

      expect(await exists('s-alice-again')).toBe(true);
    });

    test('refuses anything but an urlencoded body', async () => {
      const token = await signToken(claims());
      await expectGenericRefusal(
        await post(JSON.stringify({ logout_token: token }), { contentType: 'application/json' }),
      );
      await expectGenericRefusal(
        await post(`logout_token=${token}`, { contentType: 'text/plain' }),
      );
      await expectGenericRefusal(await post(`logout_token=${token}`, { contentType: null }));
    });

    test('refuses a body with no logout_token, an empty one, or two', async () => {
      const token = await signToken(claims());
      await expectGenericRefusal(await post('other=1'));
      await expectGenericRefusal(await post('logout_token='));
      await expectGenericRefusal(await post(''));
      await expectGenericRefusal(await post(`logout_token=${token}&logout_token=${token}`));
    });

    test('refuses a body over 16 KB', async () => {
      const response = await post(`logout_token=${'a'.repeat(LOGOUT_TOKEN_MAX_BODY_BYTES + 1)}`);
      await expectGenericRefusal(response);
    });

    test('answers 404 for a provider that is not configured', async () => {
      const response = await post(form(await signToken(claims())), {
        path: '/auth/oidc/nobody/backchannel-logout',
      });
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'not_found' });
    });

    test('is limited by the provider route limiter', async () => {
      const statuses: number[] = [];
      for (let index = 0; index < 51; index += 1) {
        statuses.push((await post('other=1')).status);
      }
      expect(statuses.slice(0, 50).every((status) => status === 400)).toBe(true);
      expect(statuses[50]).toBe(429);
    });
  });

  describe('logging', () => {
    test('logs which check failed, and never the token', async () => {
      const withNonce = await signToken(claims({ nonce: 'secret-nonce-value' }));
      await createSession('s-alice', { idpSid: 'sid-alice' });
      const accepted = await signToken(claims());

      await post(form(withNonce));
      await post(form(accepted));
      await post(form(accepted));
      await post(`logout_token=${withNonce}&logout_token=${withNonce}`);

      const { log } = harness.oidc;
      const logged = JSON.stringify(
        [log.debug, log.info, log.warn, log.error].flatMap((fn) => fn.mock.calls),
      );
      expect(logged).toContain('nonce-present');
      expect(logged).toContain('jti-replayed');
      expect(logged).toContain('logout_token-missing');
      expect(logged).not.toContain('secret-nonce-value');
      for (const part of [...withNonce.split('.'), ...accepted.split('.')]) {
        expect(logged).not.toContain(part);
      }
    });
  });

  describe('replay table', () => {
    test('is bounded', () => {
      const { logoutTokenReplayCache } = harness.oidc;
      expect(logoutTokenReplayCache).toBeInstanceOf(LogoutTokenReplayCache);
      for (let index = 0; index < LOGOUT_TOKEN_REPLAY_MAX_ENTRIES + 50; index += 1) {
        logoutTokenReplayCache.claim(`key-${index}`, Date.now());
      }
      expect(logoutTokenReplayCache.size).toBe(LOGOUT_TOKEN_REPLAY_MAX_ENTRIES);
    });
  });

  describe('several providers on one app', () => {
    test('each answers for its own name and ends only its own sessions', async () => {
      const first = createOidc();
      const second = createOidc();
      second.name = 'idp2';
      const store = new SessionStore({ ttlMs: 3_600_000 });
      stores.push(store);
      const app = express();
      app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, store })); // gitleaks:allow
      first.getAuthenticator(app);
      second.getAuthenticator(app);
      const server = http.createServer(app);
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const target: Harness = {
        oidc: second,
        store,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      };
      await createSession('s-first', { idpSid: 'sid-alice', providerId: 'oidc.idp1' }, target);
      await createSession('s-second', { idpSid: 'sid-alice', providerId: 'oidc.idp2' }, target);

      const response = await post(form(await signToken(claims())), {
        target,
        path: '/auth/oidc/idp2/backchannel-logout',
      });

      expect(response.status).toBe(200);
      expect(await exists('s-first', target)).toBe(true);
      expect(await exists('s-second', target)).toBe(false);
      expect(first.log.info).not.toHaveBeenCalled();
    });
  });

  describe('faults on this side', () => {
    test('answers 500 and lets the token be retried when a session cannot be deleted', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });
      const token = await signToken(claims());
      vi.spyOn(harness.store, 'destroy').mockImplementationOnce((_sid, callback) =>
        callback?.(new Error('disk is full')),
      );

      const failed = await post(form(token));
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({ error: 'server_error' });
      expect(await exists('s-alice')).toBe(true);

      const retried = await post(form(token));
      expect(retried.status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
    });

    test('audits the sessions that went before a delete failed', async () => {
      await createSession('s-1', { idpSid: 'sid-1', idpSub: 'sub-alice' });
      await createSession('s-2', { idpSid: 'sid-2', idpSub: 'sub-alice' });
      const realDestroy = harness.store.destroy.bind(harness.store);
      vi.spyOn(harness.store, 'destroy').mockImplementation((sid, callback) =>
        sid === 's-2' ? callback?.(new Error('disk is full')) : realDestroy(sid, callback),
      );

      const response = await post(
        form(await signToken(claims({ sid: undefined, sub: 'sub-alice' }))),
      );

      expect(response.status).toBe(500);
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
      expect(recordAuditEvent.mock.calls[0][0]).toMatchObject({
        status: 'info',
        details: 'reason=idp-backchannel-logout; provider=idp1; sessions=1; incomplete',
      });
    });

    test('answers 500 when there is no session store', async () => {
      const bare = await start({ withSession: false });

      const response = await post(form(await signToken(claims())), { target: bare });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'server_error' });
    });

    test('answers 500 when discovery has not completed', async () => {
      const undiscovered = createOidc();
      undiscovered.client = undefined;
      undiscovered.openidClient = {
        ...undiscovered.openidClient,
        ClientSecretPost: vi.fn(),
        discovery: vi.fn().mockRejectedValue(new Error('idp is unreachable')),
      };
      const target = await start({ oidc: undiscovered });

      const response = await post(form(await signToken(claims())), { target });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'server_error' });
    });

    test('answers 500 when the provider publishes no jwks_uri', async () => {
      const keyless = createOidc();
      keyless.client = new Configuration(
        { issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth` },
        CLIENT_ID,
        CLIENT_SECRET,
        ClientSecretPost(CLIENT_SECRET),
      );
      const target = await start({ oidc: keyless });

      const response = await post(form(await signToken(claims())), { target });

      expect(response.status).toBe(500);
    });
  });

  describe('signing algorithm', () => {
    test('is the configured ID token algorithm, with the client secret for HS256', async () => {
      const target = await start({ oidc: createOidc({ idtokensignedalg: 'HS256' }) });
      await createSession('s-alice', { idpSid: 'sid-alice' }, target);
      const secret = new TextEncoder().encode(CLIENT_SECRET);

      const rs256 = await post(form(await signToken(claims())), { target });
      expect(rs256.status).toBe(400);
      expect(await exists('s-alice', target)).toBe(true);

      const hs256 = await post(form(await signToken(claims(), 'HS256', secret)), { target });
      expect(hs256.status).toBe(200);
      expect(await exists('s-alice', target)).toBe(false);
    });

    test('refuses an RS256 token when the provider is configured for another algorithm', async () => {
      const target = await start({ oidc: createOidc({ idtokensignedalg: 'ES256' }) });
      await expectGenericRefusal(await post(form(await signToken(claims())), { target }));
    });
  });
});
