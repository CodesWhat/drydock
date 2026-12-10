import { getTotpFactor, removeTotpFactor, type TotpRequestError } from '@/services/totp-factor';

const fetchMock = vi.fn();

function reply(status: number, body?: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name] ?? null },
    json: async () => {
      if (body === undefined) {
        throw new SyntaxError('no body');
      }
      return body;
    },
  };
}

async function failure(retryAfter: string | undefined, error: unknown = 'Locked') {
  fetchMock.mockResolvedValueOnce(
    reply(423, { error }, retryAfter === undefined ? {} : { 'Retry-After': retryAfter }),
  );
  try {
    await getTotpFactor();
  } catch (caught) {
    return caught as TotpRequestError;
  }
  throw new Error('expected rejection');
}

describe('totp-factor service mutation guards', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('Retry-After parsing', () => {
    it('trims whitespace around a numeric value', async () => {
      expect((await failure(' 7 ')).retryAfterSeconds).toBe(7);
    });

    it('rejects a value with trailing text', async () => {
      expect((await failure('5 seconds')).retryAfterSeconds).toBeUndefined();
    });

    it('rejects a value with leading text', async () => {
      expect((await failure('about 5')).retryAfterSeconds).toBeUndefined();
    });

    it('rejects an HTTP date', async () => {
      expect((await failure('Wed, 21 Oct 2026 07:28:00 GMT')).retryAfterSeconds).toBeUndefined();
    });

    it('leaves it undefined when the header is absent', async () => {
      expect((await failure(undefined)).retryAfterSeconds).toBeUndefined();
    });
  });

  it('trims the server error message', async () => {
    expect((await failure(undefined, '  Locked out  ')).message).toBe('Locked out');
  });

  describe('request shape', () => {
    it('sends a bare GET with credentials only', async () => {
      fetchMock.mockResolvedValueOnce(
        reply(200, { status: 'unenrolled', recoveryCodesRemaining: 0, managementAllowed: true }),
      );
      await getTotpFactor();
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(Object.keys(init)).toEqual(['credentials']);
      expect(init.credentials).toBe('include');
    });

    it('sends the method, JSON headers and body when there is a body', async () => {
      fetchMock.mockResolvedValueOnce(reply(204));
      await removeTotpFactor({ password: 'p' });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('/api/v1/auth/totp-factor');
      expect(init).toEqual({
        method: 'DELETE',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'p' }),
      });
    });
  });
});
