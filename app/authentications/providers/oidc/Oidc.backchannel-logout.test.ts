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
  BACKCHANNEL_LOGOUT_RATE_LIMIT,
  ExpiringKeySet,
  hashIdpValue,
  LOGOUT_MARKER_TTL_MS,
  LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
  LOGOUT_TOKEN_MAX_AGE_SECONDS,
  LOGOUT_TOKEN_MAX_BODY_BYTES,
  LOGOUT_TOKEN_REPLAY_MAX_ENTRIES,
  subjectLogoutKey,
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

async function start(
  options: { withSession?: boolean; oidc?: any; before?: express.RequestHandler } = {},
): Promise<Harness> {
  const store = new SessionStore({ ttlMs: 3_600_000 });
  stores.push(store);
  const oidc = options.oidc ?? createOidc();
  const app = express();
  if (options.before !== undefined) {
    app.use(options.before);
  }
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
    exp: nowSeconds() + 300,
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

/**
 * A session the way a login records it: with the issuer and client it was
 * verified against and the time it completed (a minute ago, unless told
 * otherwise). Pass a field as `undefined` to leave it off, as an older session is.
 */
async function createSession(
  sid: string,
  identity: {
    idpSid?: string;
    idpSub?: string;
    idpIssHash?: string;
    idpClientIdHash?: string;
    issuedAt?: number;
    providerId?: string;
    username?: string;
  } = {},
  target: Harness = harness,
) {
  const {
    username = 'alice@example.com',
    providerId = 'oidc.idp1',
    idpSid,
    idpSub,
    ...ids
  } = {
    idpIssHash: hashIdpValue(ISSUER),
    idpClientIdHash: hashIdpValue(CLIENT_ID),
    issuedAt: Date.now() - 60_000,
    ...identity,
  };
  await new Promise<void>((resolve, reject) => {
    target.store.set(
      sid,
      {
        cookie: { originalMaxAge: 60_000, expires: new Date(Date.now() + 60_000) },
        passport: {
          user: serializeSessionUser({
            username,
            identity: {
              type: 'oidc',
              providerId,
              // A login stores the provider's sid and sub as digests.
              ...(idpSid === undefined ? {} : { idpSidHash: hashIdpValue(idpSid) }),
              ...(idpSub === undefined ? {} : { idpSubHash: hashIdpValue(idpSub) }),
              ...ids,
            },
          }),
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
  expect(await response.text()).toBe('{"error":"invalid_request","code":"bad-request"}');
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
        containerName: 'authentication',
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

    const refusedFor = (target: Harness, reason: string) =>
      expect(target.oidc.log.warn).toHaveBeenCalledWith(expect.stringContaining(`(${reason})`));

    test('refuses a JSON body even when an earlier parser has already read it', async () => {
      const target = await start({ before: express.json() });
      await createSession('s-alice', { idpSid: 'sid-alice' }, target);
      const body = JSON.stringify({ logout_token: await signToken(claims()) });

      await expectGenericRefusal(await post(body, { target, contentType: 'application/json' }));

      refusedFor(target, 'content-type-invalid');
      expect(await exists('s-alice', target)).toBe(true);
    });

    test.each([
      ['is over 16 KB', () => `&pad=${'a'.repeat(LOGOUT_TOKEN_MAX_BODY_BYTES)}`],
      ['has more than 10 parameters', () => '&p=1'.repeat(10)],
    ])('refuses a good token in a body that %s', async (_name, padding) => {
      await createSession('s-alice', { idpSid: 'sid-alice' });

      await expectGenericRefusal(await post(`${form(await signToken(claims()))}${padding()}`));

      refusedFor(harness, 'body-invalid');
      expect(await exists('s-alice')).toBe(true);
    });

    test('reads parameter names literally, so a bracketed one is just another parameter', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });

      const response = await post(`${form(await signToken(claims()))}&logout_token%5Bextra%5D=1`);

      expect(response.status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
    });

    test('calls an empty logout_token missing', async () => {
      await expectGenericRefusal(await post('logout_token='));

      refusedFor(harness, 'logout_token-missing');
    });

    test('refuses, without failing, a body that was consumed before the route', async () => {
      const target = await start({
        before: (req, _res, next) => {
          req.on('end', () => next());
          req.resume();
        },
      });

      await expectGenericRefusal(await post(form(await signToken(claims())), { target }));

      refusedFor(target, 'logout_token-missing');
    });

    test('answers 404 for a provider that is not configured', async () => {
      const response = await post(form(await signToken(claims())), {
        path: '/auth/oidc/nobody/backchannel-logout',
      });
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'not_found', code: 'not-found' });
    });

    test('is limited to 300 calls per window, as a limit of its own', async () => {
      expect(harness.oidc.backchannelLogoutRateLimit).toBe(BACKCHANNEL_LOGOUT_RATE_LIMIT);
      expect(BACKCHANNEL_LOGOUT_RATE_LIMIT).toBe(300);

      const oidc = createOidc();
      oidc.backchannelLogoutRateLimit = 5;
      const target = await start({ oidc });
      const statuses: number[] = [];
      for (let index = 0; index < 6; index += 1) {
        statuses.push((await post('other=1', { target })).status);
      }
      expect(statuses.slice(0, 5).every((status) => status === 400)).toBe(true);
      expect(statuses[5]).toBe(429);
      // The limiter answers this one, not the handler, and it must not be cached either.
      const limited = await post('other=1', { target });
      expect(limited.status).toBe(429);
      expect(limited.headers.get('cache-control')).toBe('no-store');
    });

    test('is not used up by browser traffic from the same address', async () => {
      // The browser routes of the provider allow 50 calls a window.
      for (let index = 0; index < 55; index += 1) {
        await fetch(`${harness.url}/auth/oidc/idp1/cb`);
      }
      expect((await fetch(`${harness.url}/auth/oidc/idp1/cb`)).status).toBe(429);
      expect((await fetch(`${harness.url}/auth/oidc/idp1/redirect`)).status).toBe(429);

      await createSession('s-alice', { idpSid: 'sid-alice' });
      const response = await post(form(await signToken(claims())));

      expect(response.status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
    });

    test('does not use up the browser budget either', async () => {
      const oidc = createOidc();
      oidc.backchannelLogoutRateLimit = 60;
      const target = await start({ oidc });
      for (let index = 0; index < 55; index += 1) {
        await post('other=1', { target });
      }
      expect((await fetch(`${target.url}/auth/oidc/idp1/cb`)).status).not.toBe(429);
    });

    test('a mixed-case path is the back-channel route: its own bucket, its own statuses', async () => {
      const mixedCase = '/auth/oidc/idp1/BackChannel-Logout';
      const statuses: number[] = [];
      for (let index = 0; index < 55; index += 1) {
        statuses.push((await post('other=1', { path: mixedCase })).status);
      }
      // Refused as a bad request, not rate limited: the browser bucket (50) wasn't spent.
      expect(statuses.every((status) => status === 400)).toBe(true);
      expect((await fetch(`${harness.url}/auth/oidc/idp1/cb`)).status).not.toBe(429);

      await createSession('s-alice', { idpSid: 'sid-alice' });
      const response = await post(form(await signToken(claims())), { path: mixedCase });
      expect(response.status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
    });

    test('a mixed-case path spends the back-channel bucket', async () => {
      const oidc = createOidc();
      oidc.backchannelLogoutRateLimit = 3;
      const target = await start({ oidc });
      const statuses: number[] = [];
      for (const path of [
        '/auth/oidc/idp1/BACKCHANNEL-LOGOUT',
        '/auth/oidc/idp1/backchannel-logout',
        '/auth/oidc/idp1/BackChannel-Logout/',
        '/auth/oidc/idp1/backchannel-logout',
      ]) {
        statuses.push((await post('other=1', { target, path })).status);
      }
      expect(statuses).toEqual([400, 400, 400, 429]);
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
    test('is bounded, and refuses new ids once full of live ones', () => {
      const { logoutTokenReplayCache } = harness.oidc;
      expect(logoutTokenReplayCache).toBeInstanceOf(ExpiringKeySet);
      const nowMs = Date.now();
      for (let index = 0; index < LOGOUT_TOKEN_REPLAY_MAX_ENTRIES + 50; index += 1) {
        logoutTokenReplayCache.add(`key-${index}`, nowMs, nowMs + 60_000);
      }
      expect(logoutTokenReplayCache.size).toBe(LOGOUT_TOKEN_REPLAY_MAX_ENTRIES);
    });

    test('answers 503 with Retry-After when full of live ids, and takes no session down', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });
      const nowMs = Date.now();
      const full = new ExpiringKeySet(1);
      full.add('live', nowMs, nowMs + 120_000);
      harness.oidc.logoutTokenReplayCache = full;
      const token = await signToken(claims());

      const response = await post(form(token));

      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(119);
      expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(120);
      expect(await response.json()).toEqual({
        error: 'temporarily_unavailable',
        code: 'service-unavailable',
      });
      expect(await exists('s-alice')).toBe(true);
      expect(full.has('live', Date.now())).toBe(true);
      expect(full.size).toBe(1);

      // Once there is room, the same token is accepted.
      full.forget('live');
      expect((await post(form(token))).status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
    });
  });

  describe('a login still in flight', () => {
    const markerFor = (sid: string) => ExpiringKeySet.keyFor(ISSUER, sid);

    test('leaves a marker for a logout of a provider session that matched nothing', async () => {
      const response = await post(form(await signToken(claims({ sid: 'sid-inflight' }))));

      expect(response.status).toBe(200);
      expect(harness.oidc.logoutMarkers.has(markerFor('sid-inflight'), Date.now())).toBe(true);
    });

    test('leaves a marker even when sessions were ended, since the login may be the next one', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });

      await post(form(await signToken(claims({ sid: 'sid-alice' }))));

      expect(harness.oidc.logoutMarkers.has(markerFor('sid-alice'), Date.now())).toBe(true);
    });

    test('keeps the marker for max age plus the clock tolerance', async () => {
      await post(form(await signToken(claims({ sid: 'sid-inflight' }))));

      const lifetimeMs =
        (LOGOUT_TOKEN_MAX_AGE_SECONDS + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS) * 1000;
      expect(LOGOUT_MARKER_TTL_MS).toBe(lifetimeMs);
      expect(
        harness.oidc.logoutMarkers.has(markerFor('sid-inflight'), Date.now() + lifetimeMs - 5000),
      ).toBe(true);
      expect(
        harness.oidc.logoutMarkers.has(markerFor('sid-inflight'), Date.now() + lifetimeMs + 5000),
      ).toBe(false);
    });

    test('marks no session for a logout by sub alone', async () => {
      const response = await post(
        form(await signToken(claims({ sid: undefined, sub: 'sub-alice' }))),
      );

      expect(response.status).toBe(200);
      expect(harness.oidc.logoutMarkers.size).toBe(0);
    });

    test('marks nothing for a token that was refused', async () => {
      await expectGenericRefusal(await post(form(await signToken(claims({ nonce: 'abc' })))));

      expect(harness.oidc.logoutMarkers.size).toBe(0);
    });

    test('asks the provider to try again when the marker table is full of live ones', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });
      const nowMs = Date.now();
      const full = new ExpiringKeySet(1);
      full.add('live', nowMs, nowMs + 90_000);
      harness.oidc.logoutMarkers = full;
      const token = await signToken(claims());

      const response = await post(form(token));

      expect(response.status).toBe(503);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(89);
      expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(90);
      expect(await exists('s-alice')).toBe(true);

      full.forget('live');
      expect((await post(form(token))).status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
    });
  });

  describe('binding a session to the issuer, the client and a login time', () => {
    test('does not end a session of another issuer that has the same sub', async () => {
      await createSession('s-same', { idpSub: 'sub-alice' });
      await createSession('s-other-issuer', {
        idpSub: 'sub-alice',
        idpIssHash: hashIdpValue('https://other-idp.example.com'),
      });

      const response = await post(
        form(await signToken(claims({ sid: undefined, sub: 'sub-alice' }))),
      );

      expect(response.status).toBe(200);
      expect(await exists('s-same')).toBe(false);
      expect(await exists('s-other-issuer')).toBe(true);
    });

    test('does not end a session of another issuer that has the same sid', async () => {
      await createSession('s-other-issuer', {
        idpSid: 'sid-alice',
        idpIssHash: hashIdpValue('https://other-idp.example.com'),
      });

      await post(form(await signToken(claims({ sid: 'sid-alice' }))));

      expect(await exists('s-other-issuer')).toBe(true);
    });

    test('does not end a session of another client of the same issuer', async () => {
      await createSession('s-other-client', {
        idpSid: 'sid-alice',
        idpClientIdHash: hashIdpValue('someone-else'),
      });

      await post(form(await signToken(claims({ sid: 'sid-alice' }))));

      expect(await exists('s-other-client')).toBe(true);
    });

    test('does not end a session made before the issuer and login time were recorded', async () => {
      await createSession('s-no-iss', { idpSid: 'sid-alice', idpIssHash: undefined });
      await createSession('s-no-client', { idpSid: 'sid-alice', idpClientIdHash: undefined });
      await createSession('s-no-time', { idpSid: 'sid-alice', issuedAt: undefined });
      await createSession('s-sub-no-iss', { idpSub: 'sub-alice', idpIssHash: undefined });

      await post(form(await signToken(claims({ sid: 'sid-alice' }))));
      await post(form(await signToken(claims({ sid: undefined, sub: 'sub-alice' }))));

      for (const sid of ['s-no-iss', 's-no-client', 's-no-time', 's-sub-no-iss']) {
        expect(await exists(sid)).toBe(true);
      }
    });

    test('ends sessions up to the token iat plus the tolerance, and not the ones after', async () => {
      const iat = nowSeconds() - 100;
      const cutoffMs = (iat + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS) * 1000;
      await createSession('s-before', { idpSid: 'sid-alice', issuedAt: cutoffMs - 60_000 });
      await createSession('s-at-cutoff', { idpSid: 'sid-alice', issuedAt: cutoffMs });
      await createSession('s-after', { idpSid: 'sid-alice', issuedAt: cutoffMs + 1 });

      const response = await post(form(await signToken(claims({ sid: 'sid-alice', iat }))));

      expect(response.status).toBe(200);
      expect(await exists('s-before')).toBe(false);
      expect(await exists('s-at-cutoff')).toBe(false);
      expect(await exists('s-after')).toBe(true);
    });

    test('a retry after a partial failure leaves the login that came in between', async () => {
      const iat = nowSeconds() - 200;
      await createSession('s-old', { idpSid: 'sid-alice', issuedAt: (iat - 60) * 1000 });
      const token = await signToken(claims({ sid: 'sid-alice', iat }));
      vi.spyOn(harness.store, 'destroy').mockImplementationOnce((_sid, callback) =>
        callback?.(new Error('disk is full')),
      );

      expect((await post(form(token))).status).toBe(500);
      // The person signs in again, the same provider session id and all.
      await createSession('s-new', { idpSid: 'sid-alice', issuedAt: Date.now() });
      const retried = await post(form(token));

      expect(retried.status).toBe(200);
      expect(await exists('s-old')).toBe(false);
      expect(await exists('s-new')).toBe(true);
    });

    test('matches a session of an issuer and client id far over 512 characters', async () => {
      const issuer = `https://idp.example.com/${'i'.repeat(2000)}`;
      const clientId = 'c'.repeat(2000);
      const oidc = createOidc({ clientid: clientId });
      oidc.client = new Configuration(
        { issuer, authorization_endpoint: `${issuer}/auth`, jwks_uri: JWKS_URI },
        clientId,
        CLIENT_SECRET,
        ClientSecretPost(CLIENT_SECRET),
      );
      const target = await start({ oidc });
      await createSession(
        's-long',
        {
          idpSid: 'sid-alice',
          idpIssHash: hashIdpValue(issuer),
          idpClientIdHash: hashIdpValue(clientId),
        },
        target,
      );
      await createSession('s-short', { idpSid: 'sid-alice' }, target);

      const response = await post(form(await signToken(claims({ iss: issuer, aud: clientId }))), {
        target,
      });

      expect(response.status).toBe(200);
      expect(await exists('s-long', target)).toBe(false);
      expect(await exists('s-short', target)).toBe(true);
    });
  });

  describe('a sid or sub of any length', () => {
    test('a 2000-character sid ends its session, and only that one', async () => {
      const sid = 's'.repeat(2000);
      await createSession('s-long', { idpSid: sid });
      await createSession('s-short', { idpSid: 'sid-alice' });

      const response = await post(form(await signToken(claims({ sid }))));

      expect(response.status).toBe(200);
      expect(await exists('s-long')).toBe(false);
      expect(await exists('s-short')).toBe(true);
      expect(harness.oidc.logoutMarkers.has(ExpiringKeySet.keyFor(ISSUER, sid), Date.now())).toBe(
        true,
      );
    });

    test('a 2000-character sub ends its sessions, and only those', async () => {
      const sub = 'x'.repeat(2000);
      await createSession('s-long', { idpSub: sub });
      await createSession('s-long-too', { idpSid: 'sid-1', idpSub: sub });
      await createSession('s-short', { idpSub: 'sub-alice' });

      const response = await post(form(await signToken(claims({ sid: undefined, sub }))));

      expect(response.status).toBe(200);
      expect(await exists('s-long')).toBe(false);
      expect(await exists('s-long-too')).toBe(false);
      expect(await exists('s-short')).toBe(true);
      expect(
        harness.oidc.logoutSubjectMarkers.has(subjectLogoutKey(ISSUER, CLIENT_ID, sub), Date.now()),
      ).toBe(true);
    });

    test('a sid that differs only past 512 characters is another session', async () => {
      const common = 's'.repeat(600);
      await createSession('s-a', { idpSid: `${common}a` });
      await createSession('s-b', { idpSid: `${common}b` });

      await post(form(await signToken(claims({ sid: `${common}a` }))));

      expect(await exists('s-a')).toBe(false);
      expect(await exists('s-b')).toBe(true);
    });
  });

  describe('the time the logout arrived, before the key set was fetched', () => {
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    /** An IdP whose key set takes as long as the test says, and tells it when it was asked. */
    function slowKeys() {
      let release: () => void = () => undefined;
      let asked: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const wasAsked = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const getKey = (async (header: never, token: never) => {
        asked();
        await gate;
        return localJwks(header, token);
      }) as never;
      return { getKey, release, wasAsked };
    }

    test('a sign-in completed while the key set loads survives the logout', async () => {
      const keys = slowKeys();
      const oidc = createOidc();
      oidc.bearerJwks = { uri: JWKS_URI, getKey: keys.getKey };
      const target = await start({ oidc });
      await createSession('s-old', { idpSid: 'sid-alice', issuedAt: Date.now() - 60_000 }, target);
      const token = await signToken(claims({ sid: 'sid-alice', iat: nowSeconds() }));

      const pending = post(form(token), { target });
      await keys.wasAsked;
      await pause(25);
      // The person signs in again after the logout arrived, while its token is still being checked.
      await createSession('s-new', { idpSid: 'sid-alice', issuedAt: Date.now() }, target);
      await pause(25);
      keys.release();
      const response = await pending;

      expect(response.status).toBe(200);
      expect(await exists('s-old', target)).toBe(false);
      expect(await exists('s-new', target)).toBe(true);
    });

    test('the marker of a sub-only logout is dated by arrival, not by when it was verified', async () => {
      const keys = slowKeys();
      const oidc = createOidc();
      oidc.bearerJwks = { uri: JWKS_URI, getKey: keys.getKey };
      const target = await start({ oidc });
      const token = await signToken(
        claims({ sid: undefined, sub: 'sub-alice', iat: nowSeconds() + 5 }),
      );

      const before = Date.now();
      const pending = post(form(token), { target });
      await keys.wasAsked;
      await pause(40);
      const releasedAt = Date.now();
      keys.release();
      expect((await pending).status).toBe(200);

      const markedAt = oidc.logoutSubjectMarkers.get(
        subjectLogoutKey(ISSUER, CLIENT_ID, 'sub-alice'),
        Date.now(),
      );
      expect(markedAt).toBeGreaterThanOrEqual(before);
      expect(markedAt).toBeLessThan(releasedAt - 20);
    });
  });

  describe('the cutoff a retry shares with the first attempt', () => {
    const failOnce = () =>
      vi
        .spyOn(harness.store, 'destroy')
        .mockImplementationOnce((_sid, callback) => callback?.(new Error('disk is full')));
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    test('a sign-in made after the first attempt survives the retry of a fresh token', async () => {
      await createSession('s-old', { idpSid: 'sid-alice', issuedAt: Date.now() - 60_000 });
      const token = await signToken(claims({ sid: 'sid-alice', iat: nowSeconds() }));
      failOnce();

      expect((await post(form(token))).status).toBe(500);
      await pause(25);
      // The person signs in again after the first attempt, still inside the iat skew window.
      await createSession('s-new', { idpSid: 'sid-alice', issuedAt: Date.now() });
      const retried = await post(form(token));

      expect(retried.status).toBe(200);
      expect(await exists('s-old')).toBe(false);
      expect(await exists('s-new')).toBe(true);
    });

    test('the cutoff is the earlier of iat plus the skew and the first arrival', async () => {
      const iat = nowSeconds() + 20;
      const before = Date.now();
      await createSession('s-past', { idpSid: 'sid-alice', issuedAt: before - 1000 });
      await createSession('s-later', { idpSid: 'sid-alice', issuedAt: before + 10_000 });

      const response = await post(form(await signToken(claims({ sid: 'sid-alice', iat }))));

      expect(response.status).toBe(200);
      expect(await exists('s-past')).toBe(false);
      expect(await exists('s-later')).toBe(true);
    });

    test('is kept while the token may be retried and dropped once it has been served', async () => {
      await createSession('s-old', { idpSid: 'sid-alice', issuedAt: Date.now() - 60_000 });
      const token = await signToken(claims({ sid: 'sid-alice' }));
      failOnce();

      expect((await post(form(token))).status).toBe(500);
      expect(harness.oidc.logoutCutoffs.size).toBe(1);
      expect(harness.oidc.logoutTokenReplayCache.size).toBe(0);

      expect((await post(form(token))).status).toBe(200);
      expect(harness.oidc.logoutCutoffs.size).toBe(0);
    });

    test('asks the provider to try again when the table of cutoffs is full of live ones', async () => {
      await createSession('s-old', { idpSid: 'sid-alice', issuedAt: Date.now() - 60_000 });
      const nowMs = Date.now();
      const full = new ExpiringKeySet(1);
      full.add('live', nowMs, nowMs + 45_000, nowMs);
      harness.oidc.logoutCutoffs = full;
      const token = await signToken(claims({ sid: 'sid-alice' }));

      const response = await post(form(token));

      expect(response.status).toBe(503);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(44);
      expect(await exists('s-old')).toBe(true);
      expect(harness.oidc.logoutTokenReplayCache.size).toBe(0);
      expect(harness.oidc.logoutMarkers.size).toBe(0);

      full.forget('live');
      expect((await post(form(token))).status).toBe(200);
      expect(await exists('s-old')).toBe(false);
    });
  });

  describe('a logout that names only the subject, against a login still in flight', () => {
    const subjectKey = (sub = 'sub-alice') => subjectLogoutKey(ISSUER, CLIENT_ID, sub);
    const subOnly = (overrides: Claims = {}) =>
      claims({ sid: undefined, sub: 'sub-alice', ...overrides });

    test('records when it was issued, keyed by issuer, client and subject', async () => {
      const iat = nowSeconds() - 100;

      const response = await post(form(await signToken(subOnly({ iat }))));

      expect(response.status).toBe(200);
      expect(harness.oidc.logoutSubjectMarkers.get(subjectKey(), Date.now())).toBe(iat * 1000);
      expect(harness.oidc.logoutSubjectMarkers.get(subjectKey('sub-bob'), Date.now())).toBe(
        undefined,
      );
      expect(harness.oidc.logoutMarkers.size).toBe(0);
    });

    test('records the time it arrived when the iat is ahead of it', async () => {
      const before = Date.now();

      await post(form(await signToken(subOnly({ iat: nowSeconds() + 20 }))));

      const markedAt = harness.oidc.logoutSubjectMarkers.get(subjectKey(), Date.now());
      expect(markedAt).toBeGreaterThanOrEqual(before);
      expect(markedAt).toBeLessThanOrEqual(Date.now());
    });

    test('keeps it for max age plus the clock tolerance', async () => {
      await post(form(await signToken(subOnly())));

      const lifetimeMs = LOGOUT_MARKER_TTL_MS;
      const markers = harness.oidc.logoutSubjectMarkers;
      expect(markers.has(subjectKey(), Date.now() + lifetimeMs - 5000)).toBe(true);
      expect(markers.has(subjectKey(), Date.now() + lifetimeMs + 5000)).toBe(false);
    });

    test('a later logout raises the time, and an earlier one does not lower it', async () => {
      const iat = nowSeconds() - 100;
      await post(form(await signToken(subOnly({ iat }))));
      await post(form(await signToken(subOnly({ iat: iat + 50 }))));
      expect(harness.oidc.logoutSubjectMarkers.get(subjectKey(), Date.now())).toBe(
        (iat + 50) * 1000,
      );

      await post(form(await signToken(subOnly({ iat: iat - 50 }))));
      expect(harness.oidc.logoutSubjectMarkers.get(subjectKey(), Date.now())).toBe(
        (iat + 50) * 1000,
      );
    });

    test('is not recorded for a logout with a sid, or for a token that was refused', async () => {
      await post(form(await signToken(claims({ sid: 'sid-alice', sub: 'sub-alice' }))));
      await expectGenericRefusal(await post(form(await signToken(subOnly({ nonce: 'abc' })))));

      expect(harness.oidc.logoutSubjectMarkers.size).toBe(0);
    });

    test('asks the provider to try again when the table is full of live ones', async () => {
      await createSession('s-alice', { idpSub: 'sub-alice' });
      const nowMs = Date.now();
      const full = new ExpiringKeySet(1);
      full.add('live', nowMs, nowMs + 70_000, nowMs);
      harness.oidc.logoutSubjectMarkers = full;
      const token = await signToken(subOnly());

      const response = await post(form(token));

      expect(response.status).toBe(503);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(69);
      expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(70);
      expect(await response.json()).toEqual({
        error: 'temporarily_unavailable',
        code: 'service-unavailable',
      });
      expect(await exists('s-alice')).toBe(true);

      full.forget('live');
      expect((await post(form(token))).status).toBe(200);
      expect(await exists('s-alice')).toBe(false);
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

    async function startTwoProviders(): Promise<{ first: any; second: any; target: Harness }> {
      const first = createOidc();
      first.backchannelLogoutRateLimit = 2;
      const second = createOidc();
      second.name = 'idp2';
      second.backchannelLogoutRateLimit = 3;
      const store = new SessionStore({ ttlMs: 3_600_000 });
      stores.push(store);
      const app = express();
      app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, store })); // gitleaks:allow
      first.getAuthenticator(app);
      second.getAuthenticator(app);
      const server = http.createServer(app);
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return {
        first,
        second,
        target: {
          oidc: second,
          store,
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        },
      };
    }

    test('each has a limiter bucket of its own, on the name the route resolved', async () => {
      const { target } = await startTwoProviders();

      const first = [];
      for (let index = 0; index < 3; index += 1) {
        first.push(
          (await post('other=1', { target, path: '/auth/oidc/idp1/backchannel-logout' })).status,
        );
      }
      expect(first).toEqual([400, 400, 429]);

      const second = [];
      for (let index = 0; index < 4; index += 1) {
        second.push(
          (await post('other=1', { target, path: '/auth/oidc/idp2/backchannel-logout' })).status,
        );
      }
      expect(second).toEqual([400, 400, 400, 429]);
    });

    test('a percent-encoded name is limited like the plain one', async () => {
      const { target } = await startTwoProviders();

      // "%69dp2" is "idp2": the route decodes it and dispatches it, so it counts.
      const encoded = [];
      for (let index = 0; index < 3; index += 1) {
        encoded.push(
          (await post('other=1', { target, path: '/auth/oidc/%69dp2/backchannel-logout' })).status,
        );
      }
      expect(encoded).toEqual([400, 400, 400]);
      const plain = (await post('other=1', { target, path: '/auth/oidc/idp2/backchannel-logout' }))
        .status;
      expect(plain).toBe(429);
      const spelledAgain = (
        await post('other=1', { target, path: '/auth/oidc/id%70%32/backchannel-logout' })
      ).status;
      expect(spelledAgain).toBe(429);
    });

    test('an encoded name that matches no provider is a 404, not a way around the limiter', async () => {
      const { target } = await startTwoProviders();

      const response = await post(form(await signToken(claims())), {
        target,
        path: '/auth/oidc/%69dp3/backchannel-logout',
      });

      expect(response.status).toBe(404);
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
      expect(await failed.json()).toEqual({ error: 'server_error', code: 'internal-error' });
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

    test('audits nothing when a delete failed before any session went', async () => {
      await createSession('s-alice', { idpSid: 'sid-alice' });
      vi.spyOn(harness.store, 'destroy').mockImplementationOnce((_sid, callback) =>
        callback?.(new Error('disk is full')),
      );

      const response = await post(form(await signToken(claims())));

      expect(response.status).toBe(500);
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    test('answers 500 when there is no session store', async () => {
      const bare = await start({ withSession: false });

      const response = await post(form(await signToken(claims())), { target: bare });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'server_error', code: 'internal-error' });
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
      expect(await response.json()).toEqual({ error: 'server_error', code: 'internal-error' });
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
      expect(target.oidc.log.warn).toHaveBeenCalledWith(expect.stringContaining('no jwks_uri'));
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
