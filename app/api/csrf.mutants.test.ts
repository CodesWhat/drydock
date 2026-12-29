import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockRecordAuthzDenial } = vi.hoisted(() => ({ mockRecordAuthzDenial: vi.fn() }));
vi.mock('./authz-denial.js', () => ({ recordAuthzDenial: mockRecordAuthzDenial }));

import { requireSameOriginForMutations } from './csrf.js';

function createReq({
  method = 'POST',
  protocol = 'http',
  headers = {},
  trustProxy = false,
}: {
  method?: unknown;
  protocol?: string;
  headers?: Record<string, string | undefined>;
  trustProxy?: unknown;
} = {}) {
  return {
    method,
    protocol,
    app: { get: vi.fn((key: string) => (key === 'trust proxy' ? trustProxy : undefined)) },
    get: vi.fn((name: string) => headers[String(name).toLowerCase()]),
  };
}

function run(req: ReturnType<typeof createReq>) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  requireSameOriginForMutations(req as never, res as never, next);
  return { res, next };
}

const GENERIC_MESSAGE = 'CSRF validation failed';
const PROXY_MESSAGE =
  'CSRF validation failed. If Drydock is behind a reverse proxy that terminates TLS, ' +
  'set DD_SERVER_TRUSTPROXY=1 and restart — without it Drydock sees the request as ' +
  'http:// while your browser uses https://. ' +
  'See https://getdrydock.com/docs/faq#csrf-validation-failed-403-behind-a-reverse-proxy';

describe('csrf mutant killers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('reverse proxy mismatch returns the exact actionable message', () => {
    const { res, next } = run(
      createReq({
        protocol: 'http',
        headers: {
          cookie: 'sid=1',
          host: 'drydock.example.com',
          origin: 'https://drydock.example.com',
          'x-forwarded-proto': 'https',
        },
      }),
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: PROXY_MESSAGE, code: 'forbidden' });
  });

  test('a plain mismatch returns the generic message, not the proxy hint', () => {
    const { res } = run(
      createReq({
        headers: {
          cookie: 'sid=1',
          host: 'drydock.example.com',
          origin: 'http://evil.example.net',
        },
      }),
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: GENERIC_MESSAGE, code: 'forbidden' });
  });

  describe('protocol normalization', () => {
    test.each([
      ['uppercase with trailing colon', 'HTTPS:'],
      ['padded with whitespace', '  https  '],
      ['mixed case', 'Https'],
    ])('accepts a %s protocol', (_label, protocol) => {
      const { next, res } = run(
        createReq({
          protocol,
          headers: {
            cookie: 'sid=1',
            host: 'drydock.example.com',
            origin: 'https://drydock.example.com',
          },
        }),
      );

      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    });

    test('rejects a protocol with a colon in the middle instead of stripping it', () => {
      const { next, res } = run(
        createReq({
          protocol: 'ht:tp',
          headers: {
            cookie: 'sid=1',
            host: 'drydock.example.com',
            origin: 'http://drydock.example.com',
          },
        }),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  test('fails closed when the protocol is unsupported, even for an opaque matching origin', () => {
    // Without the protocol guard the expected origin would be built from
    // "undefined://host", whose origin is the opaque string "null".
    const { next, res } = run(
      createReq({
        protocol: 'ftp',
        headers: {
          cookie: 'sid=1',
          host: 'drydock.example.com',
          origin: 'custom://drydock.example.com',
        },
      }),
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  describe('missing host', () => {
    test('rejects when no host header exists, even if the origin mimics the placeholder host', () => {
      const { next, res } = run(
        createReq({
          headers: { cookie: 'sid=1', origin: 'http://undefined' },
        }),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('rejects an empty host header', () => {
      const { next, res } = run(
        createReq({ headers: { cookie: 'sid=1', host: '', origin: 'http://' } }),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('rejects a whitespace-only host header', () => {
      const { next, res } = run(
        createReq({ headers: { cookie: 'sid=1', host: '   ', origin: 'http://drydock.local' } }),
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  test('records the csrf denial scope on every refusal path', () => {
    run(createReq({ headers: { cookie: 'sid=1', 'sec-fetch-site': 'cross-site' } }));
    run(createReq({ headers: { cookie: 'sid=1', host: 'a.example.com' } }));

    expect(mockRecordAuthzDenial).toHaveBeenCalledTimes(2);
    for (const call of mockRecordAuthzDenial.mock.calls) {
      expect(call[1]).toEqual({ scope: 'csrf' });
    }
  });
});
