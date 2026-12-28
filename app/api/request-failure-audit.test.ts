import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockRecordAuditEvent, logMock } = vi.hoisted(() => ({
  mockRecordAuditEvent: vi.fn(),
  logMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../log/index.js', () => ({ default: { child: () => logMock } }));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));

import { getAuditActor, noteAuditErrorRow, runWithAuditActor } from '../store/audit-actor.js';
import { _resetAuditThrottleForTests } from './audit-throttle.js';
import { auditFailedMutations } from './request-failure-audit.js';

function fakeRequest(overrides: Record<string, unknown> = {}): Request {
  return {
    method: 'POST',
    originalUrl: '/api/v1/containers/abc/update?force=1',
    principal: { kind: 'session', username: 'otto', role: 'operator' },
    ...overrides,
  } as unknown as Request;
}

function fakeResponse(): Response & EventEmitter {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    end: vi.fn(),
  }) as unknown as Response & EventEmitter;
}

/** Plays what the router does: set the matched route while inside its mount, then restore the mount. */
function matchRoute(req: Request, baseUrl: string, path: string): void {
  const record = req as unknown as { baseUrl?: string; route?: unknown };
  record.baseUrl = baseUrl;
  record.route = { path };
  record.baseUrl = '';
}

function serve(
  req: Request,
  res: Response & EventEmitter,
  statusCode: number,
  handler?: () => void,
) {
  const next = vi.fn(() => {
    handler?.();
  });
  auditFailedMutations(req, res, next);
  res.statusCode = statusCode;
  res.emit('finish');
  return next;
}

describe('auditFailedMutations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetAuditThrottleForTests();
  });

  test.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'writes a request-failed row when a %s ends in a 500 with no error row of its own',
    (method) => {
      serve(fakeRequest({ method }), fakeResponse(), 500);

      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'request-failed',
        status: 'error',
        containerName: 'api',
        details: `${method} /api/v1/containers/abc/update; status=500`,
        actor: 'otto',
        actorRole: 'operator',
      });
    },
  );

  test('adds the OIDC identity id beside the unchanged actor text', () => {
    serve(
      fakeRequest({
        principal: { kind: 'oidc', username: 'otto', role: 'operator', identityId: 'id-otto' },
      }),
      fakeResponse(),
      500,
    );

    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'otto', actorIdentityId: 'id-otto' }),
    );
  });

  test('names no identity id for a local user', () => {
    serve(fakeRequest(), fakeResponse(), 500);
    expect(mockRecordAuditEvent.mock.calls[0][0]).not.toHaveProperty('actorIdentityId');
  });

  test('records the status the response actually ended with', () => {
    serve(fakeRequest(), fakeResponse(), 503);
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toMatch(/status=503$/);
  });

  test.each(['GET', 'HEAD', 'OPTIONS'])('leaves a %s alone and just continues', (method) => {
    const next = serve(fakeRequest({ method }), fakeResponse(), 500);
    expect(next).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test.each([200, 201, 204, 400, 403, 404, 409, 428])(
    'does not audit a %s answer as a failed request',
    (statusCode) => {
      serve(fakeRequest(), fakeResponse(), statusCode);
      expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    },
  );

  test('stays quiet when the handler already recorded an error row', () => {
    serve(fakeRequest(), fakeResponse(), 500, () => noteAuditErrorRow());
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('still writes a row when the handler only recorded a success row', () => {
    // A success row does not count: only an error row explains a 5xx.
    serve(fakeRequest(), fakeResponse(), 500, () => undefined);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test('omits the actor and role for a request with no principal', () => {
    serve(fakeRequest({ principal: undefined }), fakeResponse(), 500);
    const row = mockRecordAuditEvent.mock.calls[0][0];
    expect(row).not.toHaveProperty('actor');
    expect(row).not.toHaveProperty('actorRole');
  });

  test('names an API key by its key name and gives it no role', () => {
    serve(
      fakeRequest({
        principal: { kind: 'api-key', username: 'ci', keyId: 'k1', scopes: ['admin'] },
      }),
      fakeResponse(),
      500,
    );
    const row = mockRecordAuditEvent.mock.calls[0][0];
    expect(row.actor).toBe('api-key:ci');
    expect(row).not.toHaveProperty('actorRole');
  });

  test('drops the query string and neutralizes control characters in the path', () => {
    serve(fakeRequest({ originalUrl: '/api/v1/x\nforged?token=secret' }), fakeResponse(), 500);
    const details = mockRecordAuditEvent.mock.calls[0][0].details as string;
    expect(details).not.toContain('secret');
    expect(details).not.toContain('\n');
  });

  test('truncates an overlong path', () => {
    serve(fakeRequest({ originalUrl: `/api/v1/${'a'.repeat(500)}` }), fakeResponse(), 500);
    expect((mockRecordAuditEvent.mock.calls[0][0].details as string).length).toBeLessThan(260);
  });

  test('audits a repeat of the same failure by the same actor once', () => {
    serve(fakeRequest(), fakeResponse(), 500);
    serve(fakeRequest(), fakeResponse(), 500);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);

    serve(
      fakeRequest({ principal: { kind: 'session', username: 'vera', role: 'viewer' } }),
      fakeResponse(),
      500,
    );
    serve(fakeRequest({ method: 'DELETE' }), fakeResponse(), 500);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(3);
  });

  test('throttles on the matched route, not the concrete path', () => {
    const matched = { baseUrl: '/api/v1/containers', route: { path: '/:id/update' } };
    serve(
      fakeRequest({ ...matched, originalUrl: '/api/v1/containers/a/update' }),
      fakeResponse(),
      500,
    );
    serve(
      fakeRequest({ ...matched, originalUrl: '/api/v1/containers/b/update' }),
      fakeResponse(),
      500,
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    // The concrete path still goes in the row.
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toContain('/api/v1/containers/a/update');
  });

  test('throttles an unmatched request on its mount, not its path', () => {
    serve(fakeRequest({ baseUrl: '/api/v1', originalUrl: '/api/v1/a' }), fakeResponse(), 500);
    serve(fakeRequest({ baseUrl: '/api/v1', originalUrl: '/api/v1/b' }), fakeResponse(), 500);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test('keys the throttle on the mount the route matched in, even after the router restores it', () => {
    const first = fakeRequest({ method: 'DELETE', originalUrl: '/api/v1/groups/x' });
    const res1 = fakeResponse();
    auditFailedMutations(first, res1, () => matchRoute(first, '/api/v1/groups', '/:id'));
    res1.statusCode = 500;
    res1.emit('finish');

    const second = fakeRequest({ method: 'DELETE', originalUrl: '/api/v1/silences/y' });
    const res2 = fakeResponse();
    auditFailedMutations(second, res2, () => matchRoute(second, '/api/v1/silences', '/:id'));
    res2.statusCode = 500;
    res2.emit('finish');

    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(2);

    // Same mount and pattern with another id is still one slot.
    const third = fakeRequest({ method: 'DELETE', originalUrl: '/api/v1/groups/z' });
    const res3 = fakeResponse();
    auditFailedMutations(third, res3, () => matchRoute(third, '/api/v1/groups', '/:id'));
    res3.statusCode = 500;
    res3.emit('finish');
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(2);
  });

  test('writes a row when the client hangs up first and the handler then fails', () => {
    const res = fakeResponse();
    auditFailedMutations(fakeRequest(), res, vi.fn());
    res.emit('close');
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();

    res.statusCode = 500;
    res.end();
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toMatch(/status=500$/);
  });

  test('writes one row when end is called more than once after the client hung up', () => {
    const res = fakeResponse();
    auditFailedMutations(fakeRequest(), res, vi.fn());
    res.emit('close');
    res.statusCode = 500;
    res.end();
    res.end();
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test('does not audit a handler that succeeds after the client hung up', () => {
    const res = fakeResponse();
    auditFailedMutations(fakeRequest(), res, vi.fn());
    res.emit('close');
    res.statusCode = 200;
    res.end();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('keeps the original end behavior and result when it wraps end after a close', () => {
    const res = fakeResponse();
    const originalEnd = res.end as unknown as ReturnType<typeof vi.fn>;
    originalEnd.mockReturnValue('ended');
    auditFailedMutations(fakeRequest(), res, vi.fn());
    res.emit('close');
    expect(res.end('body')).toBe('ended');
    expect(originalEnd).toHaveBeenCalledWith('body');
  });

  test('does not wrap end when the response object has none', () => {
    const res = fakeResponse();
    (res as unknown as { end?: unknown }).end = undefined;
    auditFailedMutations(fakeRequest(), res, vi.fn());
    expect(() => res.emit('close')).not.toThrow();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('writes the row when the connection closes before the response finishes', () => {
    const res = fakeResponse();
    auditFailedMutations(fakeRequest(), res, vi.fn());
    res.statusCode = 502;
    res.emit('close');
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toMatch(/status=502$/);
  });

  test('writes one row when both finish and close fire', () => {
    const res = fakeResponse();
    auditFailedMutations(fakeRequest(), res, vi.fn());
    res.statusCode = 500;
    res.emit('finish');
    res.emit('close');
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test('does not audit a closed connection that never got a 5xx', () => {
    const res = fakeResponse();
    auditFailedMutations(fakeRequest(), res, vi.fn());
    res.emit('close');
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('does not inherit an actor bound to whatever context the response finishes in', () => {
    mockRecordAuditEvent.mockImplementation(() => {
      expect(getAuditActor()).toBeUndefined();
    });
    runWithAuditActor('someone-else', () => {
      serve(fakeRequest({ principal: undefined }), fakeResponse(), 500);
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test('a failure to write the row is logged and never thrown', () => {
    mockRecordAuditEvent.mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => serve(fakeRequest(), fakeResponse(), 500)).not.toThrow();
    expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  });

  test('copes with a request that has no original url', () => {
    serve(fakeRequest({ originalUrl: undefined }), fakeResponse(), 500);
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toBe('POST ; status=500');
  });
});
