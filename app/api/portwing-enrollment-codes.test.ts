/**
 * Tests for the Portwing enrollment code management router. The express Router
 * is mocked so handlers can be called directly; the store is real.
 */
import { createMockRequest, createMockResponse } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const { mockRouter, mockRecordAuditEvent } = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  mockRecordAuditEvent: vi.fn(),
}));

vi.mock('express', () => ({ default: { Router: vi.fn(() => mockRouter) } }));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));
vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
  },
}));

import * as enrollmentStore from '../store/agent-enrollment-codes.js';
import type { Database } from '../store/db/driver.js';
import * as enrollmentRouter from './portwing-enrollment-codes.js';
import { getRouteScope, SESSION_ONLY } from './route-scopes.js';

type Handler = (req: unknown, res: unknown) => void;

function handlerFor(method: 'get' | 'post' | 'delete', routePath: string): Handler {
  const call = mockRouter[method].mock.calls.find((entry) => entry[0] === routePath);
  if (!call) {
    throw new Error(`No ${method.toUpperCase()} ${routePath} route registered`);
  }
  return call[call.length - 1] as Handler;
}

const session = { kind: 'session', username: 'scott' };
const recoverySession = {
  kind: 'session',
  username: 'scott',
  identity: {
    type: 'local',
    subjectId: 's'.repeat(64),
    providerId: 'basic.default',
    assurance: 'recovery',
    factorVersion: 1,
    issuedAt: 1,
  },
};

function post(body: unknown, principal: unknown = session) {
  const res = createMockResponse();
  handlerFor('post', '/')(createMockRequest({ body, principal }), res);
  return res;
}

function jsonBody(res: ReturnType<typeof createMockResponse>): Record<string, unknown> {
  return (res.json as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as Record<
    string,
    unknown
  >;
}

function errorBody(res: ReturnType<typeof createMockResponse>): Record<string, unknown> {
  return jsonBody(res);
}

let db: Database;

beforeAll(() => {
  enrollmentRouter.init();
});

beforeEach(() => {
  mockRecordAuditEvent.mockClear();
  db = createMigratedMemoryDatabase();
  enrollmentStore.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('router', () => {
  test('init returns the router', () => {
    expect(enrollmentRouter.init()).toBe(mockRouter);
  });

  test.each([
    ['get', '/'],
    ['post', '/'],
    ['delete', '/:codeId'],
  ] as const)('declares %s %s session-only so no API key reaches it', (method, routePath) => {
    expect(getRouteScope(handlerFor(method, routePath))).toBe(SESSION_ONLY);
  });
});

describe('POST /', () => {
  test('mints a code, returns the plaintext once with no-store, and audits the mint', () => {
    const res = post({ label: ' prod-edge ', expiresInHours: 48 });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    const body = jsonBody(res);
    expect(body).toMatchObject({
      label: 'prod-edge',
      createdBy: 'user:scott',
      status: 'pending',
      code: expect.stringMatching(enrollmentStore.ENROLLMENT_CODE_PATTERN),
    });
    expect(Date.parse(body.expiresAt as string) - Date.parse(body.createdAt as string)).toBe(
      48 * 60 * 60 * 1000,
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'agent-enroll-code-created',
        details: expect.stringContaining(`by=user:scott`),
      }),
    );
    expect(JSON.stringify(mockRecordAuditEvent.mock.calls)).not.toContain(body.code as string);
  });

  test('defaults to 24 hours', () => {
    const body = jsonBody(post({ label: 'x' }));
    expect(Date.parse(body.expiresAt as string) - Date.parse(body.createdAt as string)).toBe(
      24 * 60 * 60 * 1000,
    );
  });

  test.each([
    ['a missing label', {}, 'label'],
    ['a blank label', { label: '  ' }, 'label'],
    ['a long label', { label: 'x'.repeat(65) }, 'at most 64'],
    ['a zero lifetime', { label: 'x', expiresInHours: 0 }, 'expiresInHours'],
    ['a lifetime past 7 days', { label: 'x', expiresInHours: 169 }, 'expiresInHours'],
    ['a string lifetime', { label: 'x', expiresInHours: '24' }, 'expiresInHours'],
    ['an array body', [], 'label'],
    ['no body', undefined, 'label'],
    ['a null body', null, 'label'],
    ['a string body', 'label', 'label'],
  ])('answers 400 for %s', (_name, body, message) => {
    const res = post(body);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(String(errorBody(res).error)).toContain(message);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    expect(enrollmentStore.listEnrollmentCodes()).toEqual([]);
  });

  test('answers 409 once too many codes are pending', () => {
    for (let index = 0; index < enrollmentStore.ENROLLMENT_CODE_MAX_PENDING; index += 1) {
      post({ label: `h-${index}` });
    }
    mockRecordAuditEvent.mockClear();
    const res = post({ label: 'one-too-many' });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('sanitizes an unexpected failure as a 500', () => {
    db.exec('DROP TABLE agent_enrollment_codes');
    const res = post({ label: 'x' });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.set).not.toHaveBeenCalled();
  });

  test('refuses a session that signed in with a recovery code, before reading the body', () => {
    const res = post({ label: 7 }, recoverySession);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(errorBody(res)).toMatchObject({ details: { reason: 'recovery-assurance' } });
    expect(String(errorBody(res).error)).toContain('mint enrollment codes');
    expect(enrollmentStore.listEnrollmentCodes()).toEqual([]);
  });

  test('records an unknown actor when the request carries no principal', () => {
    const res = createMockResponse();
    handlerFor('post', '/')(createMockRequest({ body: { label: 'x' } }), res);
    expect(jsonBody(res).createdBy).toBe('user:unknown');
  });
});

describe('GET /', () => {
  test('lists codes without any secret and audits codes that lapsed', () => {
    const minted = jsonBody(post({ label: 'live' }));
    enrollmentStore.mintEnrollmentCode({
      label: 'lapsed',
      ttlHours: 1,
      createdBy: 'user:scott',
      now: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    mockRecordAuditEvent.mockClear();

    const res = createMockResponse();
    handlerFor('get', '/')(createMockRequest({ principal: session }), res);

    const listed = (res.json as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][0] as Array<Record<string, unknown>>;
    expect(listed.map((record) => record.status).sort()).toEqual(['expired', 'pending']);
    expect(JSON.stringify(listed)).not.toContain(minted.code as string);
    expect(JSON.stringify(listed)).not.toContain('code_hash');
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'agent-enroll-code-expired' }),
    );
  });

  test('is allowed for a recovery-code session, like listing keys', () => {
    const res = createMockResponse();
    handlerFor('get', '/')(createMockRequest({ principal: recoverySession }), res);
    expect(res.json).toHaveBeenCalledWith([]);
  });
});

describe('DELETE /:codeId', () => {
  function revoke(codeId: string, principal: unknown = session) {
    const res = createMockResponse();
    handlerFor('delete', '/:codeId')(createMockRequest({ params: { codeId }, principal }), res);
    return res;
  }

  test('revokes an unspent code and audits it', () => {
    const minted = jsonBody(post({ label: 'to-revoke' }));
    mockRecordAuditEvent.mockClear();

    const res = revoke(minted.codeId as string);

    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.send).toHaveBeenCalled();
    expect(enrollmentStore.listEnrollmentCodes()[0].status).toBe('revoked');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'agent-enroll-code-revoked',
        details: expect.stringContaining('by=user:scott'),
      }),
    );
  });

  test('is allowed for a recovery-code session', () => {
    const minted = jsonBody(post({ label: 'x' }));
    expect(revoke(minted.codeId as string, recoverySession).status).toHaveBeenCalledWith(204);
  });

  test('answers 400 for a malformed id, 404 for an unknown one', () => {
    expect(revoke('nope').status).toHaveBeenCalledWith(400);
    expect(revoke('ffffffffffff').status).toHaveBeenCalledWith(404);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test.each([
    ['one character too long', 'f'.repeat(13)],
    ['a leading extra character', `z${'f'.repeat(12)}`],
    ['a trailing extra character', `${'f'.repeat(12)}z`],
  ])('answers 400 for an id with %s', (_name, codeId) => {
    expect(revoke(codeId).status).toHaveBeenCalledWith(400);
  });

  test('answers 409 for a code that was already revoked or used', () => {
    const minted = jsonBody(post({ label: 'x' }));
    revoke(minted.codeId as string);
    mockRecordAuditEvent.mockClear();
    expect(revoke(minted.codeId as string).status).toHaveBeenCalledWith(409);

    const spent = enrollmentStore.mintEnrollmentCode({ label: 'spent', createdBy: 'user:scott' });
    enrollmentStore.consumeEnrollmentCode({
      codeId: spent.record.codeId,
      keyId: '0123456789abcdef',
      agentName: 'a',
      register: () => undefined,
    });
    expect(revoke(spent.record.codeId).status).toHaveBeenCalledWith(409);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });
});
