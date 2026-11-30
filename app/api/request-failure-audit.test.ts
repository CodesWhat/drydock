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
  return Object.assign(new EventEmitter(), { statusCode: 200 }) as unknown as Response &
    EventEmitter;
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
