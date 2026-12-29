import axios from 'axios';
import {
  fetchFromRegistryMirrors,
  getActiveRegistryMirrors,
  type MirrorRequest,
  normalizeRegistryMirrors,
  redactMirrorUrl,
  resetRegistryMirrorHealth,
  runWithRegistryMirrors,
} from './registry-mirrors.js';

vi.mock('axios', () => ({ default: vi.fn() }));
vi.mock('./token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

const axiosMock = axios as unknown as ReturnType<typeof vi.fn>;
const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;

const log = { debug: vi.fn() };

function httpError(status: number, headers: Record<string, string> = {}) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, headers },
  });
}

function networkError(code: string) {
  return Object.assign(new Error(code), { code });
}

function request(overrides: Partial<MirrorRequest> = {}): MirrorRequest {
  return {
    mirrors: ['https://mirror-a.example.com'],
    pathAndQuery: '/v2/library/nginx/tags/list?n=1000',
    method: 'get',
    accept: 'application/json',
    responseType: 'json',
    decorate: (options) => options,
    log,
    ...overrides,
  };
}

describe('normalizeRegistryMirrors', () => {
  test('strips trailing slashes, query and fragment, and de-duplicates', () => {
    expect(
      normalizeRegistryMirrors([
        'https://mirror.example.com/',
        'https://mirror.example.com//',
        'http://10.0.0.5:5000/cache/?x=1#y',
      ]),
    ).toEqual(['https://mirror.example.com', 'http://10.0.0.5:5000/cache']);
  });

  test('rejects non-http(s) schemes, garbage and non-strings', () => {
    expect(
      normalizeRegistryMirrors([
        'ftp://mirror.example.com',
        'file:///etc/passwd',
        'javascript:alert(1)',
        'not a url',
        '',
        42,
        null,
      ]),
    ).toEqual([]);
  });

  test('returns an empty list when the daemon reports no array', () => {
    expect(normalizeRegistryMirrors(undefined)).toEqual([]);
    expect(normalizeRegistryMirrors(null)).toEqual([]);
    expect(normalizeRegistryMirrors('https://mirror.example.com')).toEqual([]);
  });

  test('keeps a mirror path prefix', () => {
    expect(normalizeRegistryMirrors(['https://proxy.example.com/dockerhub/'])).toEqual([
      'https://proxy.example.com/dockerhub',
    ]);
  });
});

describe('redactMirrorUrl', () => {
  test('drops credentials, query and fragment', () => {
    expect(redactMirrorUrl('https://user:secret@mirror.example.com:5000/cache?k=v#f')).toBe(
      'https://mirror.example.com:5000/cache',
    );
    expect(redactMirrorUrl('https://mirror.example.com')).toBe('https://mirror.example.com');
  });

  test('does not echo an unparseable value', () => {
    expect(redactMirrorUrl('user:secret@@nope')).toBe('[invalid mirror url]');
  });

  test('does not echo the credentials of a value that is not a URL at all', () => {
    expect(redactMirrorUrl('https://user:hunter2@[not-a-host')).toBe('[invalid mirror url]');
  });
});

describe('runWithRegistryMirrors', () => {
  test('exposes the mirrors to async work started inside it only', async () => {
    expect(getActiveRegistryMirrors()).toEqual([]);
    const seen = await runWithRegistryMirrors(['https://m.example.com'], async () => {
      await Promise.resolve();
      return getActiveRegistryMirrors();
    });
    expect(seen).toEqual(['https://m.example.com']);
    expect(getActiveRegistryMirrors()).toEqual([]);
  });
});

describe('fetchFromRegistryMirrors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    axiosMock.mockReset();
    resetRegistryMirrorHealth();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('returns the mirror response and sends only an Accept header', async () => {
    axiosMock.mockResolvedValueOnce({ status: 200, headers: {}, data: { tags: ['1'] } });

    const response = await fetchFromRegistryMirrors(request());

    expect(response?.data).toEqual({ tags: ['1'] });
    const sent = axiosMock.mock.calls[0][0];
    expect(sent.url).toBe('https://mirror-a.example.com/v2/library/nginx/tags/list?n=1000');
    expect(sent.headers).toEqual({ Accept: 'application/json' });
    expect(sent.auth).toBeUndefined();
    expect(sent.maxRedirects).toBe(0);
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('served get'));
  });

  test.each([
    ['404', httpError(404)],
    ['500', httpError(500)],
    ['503', httpError(503)],
    ['timeout', networkError('ECONNABORTED')],
    ['network error', networkError('ECONNREFUSED')],
    ['403', httpError(403)],
  ])('returns undefined on a mirror %s so the caller goes upstream', async (_label, error) => {
    axiosMock.mockRejectedValueOnce(error);

    await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
  });

  test('tries the next mirror in order after a failure', async () => {
    axiosMock
      .mockRejectedValueOnce(httpError(404))
      .mockResolvedValueOnce({ status: 200, headers: {}, data: { tags: ['2'] } });

    const response = await fetchFromRegistryMirrors(
      request({ mirrors: ['https://mirror-a.example.com', 'https://mirror-b.example.com'] }),
    );

    expect(response?.data).toEqual({ tags: ['2'] });
    expect(axiosMock.mock.calls[0][0].url).toContain('mirror-a.example.com');
    expect(axiosMock.mock.calls[1][0].url).toContain('mirror-b.example.com');
  });

  test('keeps a mirror path prefix in the request url', async () => {
    axiosMock.mockResolvedValueOnce({ status: 200, headers: {}, data: {} });

    await fetchFromRegistryMirrors(request({ mirrors: ['https://proxy.example.com/dockerhub'] }));

    expect(axiosMock.mock.calls[0][0].url).toBe(
      'https://proxy.example.com/dockerhub/v2/library/nginx/tags/list?n=1000',
    );
  });

  describe('backoff', () => {
    test('skips a mirror for 5 minutes after 3 consecutive failures, then allows a trial', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
      axiosMock.mockRejectedValue(networkError('ECONNREFUSED'));

      for (let i = 0; i < 3; i += 1) {
        await fetchFromRegistryMirrors(request());
      }
      expect(axiosMock).toHaveBeenCalledTimes(3);

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(3);
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('in backoff'));

      vi.setSystemTime(new Date('2026-12-15T00:04:59Z'));
      await fetchFromRegistryMirrors(request());
      expect(axiosMock).toHaveBeenCalledTimes(3);

      vi.setSystemTime(new Date('2026-12-15T00:05:01Z'));
      await fetchFromRegistryMirrors(request());
      expect(axiosMock).toHaveBeenCalledTimes(4);

      // The single trial failed, so the mirror goes straight back into backoff.
      await fetchFromRegistryMirrors(request());
      expect(axiosMock).toHaveBeenCalledTimes(4);
    });

    test('a success resets the failure count', async () => {
      axiosMock
        .mockRejectedValueOnce(httpError(500))
        .mockRejectedValueOnce(httpError(500))
        .mockResolvedValueOnce({ status: 200, headers: {}, data: {} })
        .mockRejectedValueOnce(httpError(500))
        .mockRejectedValueOnce(httpError(500))
        .mockResolvedValue({ status: 200, headers: {}, data: {} });

      for (let i = 0; i < 5; i += 1) {
        await fetchFromRegistryMirrors(request());
      }
      await fetchFromRegistryMirrors(request());

      expect(axiosMock).toHaveBeenCalledTimes(6);
    });

    test('404 answers do not count toward backoff', async () => {
      axiosMock.mockRejectedValue(httpError(404));

      for (let i = 0; i < 6; i += 1) {
        await fetchFromRegistryMirrors(request());
      }

      expect(axiosMock).toHaveBeenCalledTimes(6);
    });

    test('a mirror in backoff is skipped while the next one still serves', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
      axiosMock.mockImplementation(async (options: { url: string }) => {
        if (options.url.includes('mirror-a')) {
          throw networkError('ECONNREFUSED');
        }
        return { status: 200, headers: {}, data: { tags: ['ok'] } };
      });
      const both = request({
        mirrors: ['https://mirror-a.example.com', 'https://mirror-b.example.com'],
      });

      for (let i = 0; i < 4; i += 1) {
        await fetchFromRegistryMirrors(both);
      }

      const aCalls = axiosMock.mock.calls.filter((call) => call[0].url.includes('mirror-a'));
      expect(aCalls).toHaveLength(3);
    });
  });

  describe('anonymous Bearer challenge', () => {
    const challenge = {
      'www-authenticate':
        'Bearer realm="https://auth.mirror.example.com/token",service="mirror",scope="repository:library/nginx:pull"',
    };

    test('does the standard anonymous token exchange and retries with the token', async () => {
      axiosMock
        .mockRejectedValueOnce(httpError(401, challenge))
        .mockResolvedValueOnce({ status: 200, headers: {}, data: { token: 'anon-token' } })
        .mockResolvedValueOnce({ status: 200, headers: {}, data: { tags: ['3'] } });

      const response = await fetchFromRegistryMirrors(request());

      expect(response?.data).toEqual({ tags: ['3'] });
      const tokenCall = axiosMock.mock.calls[1][0];
      const tokenUrl = new URL(tokenCall.url);
      expect(tokenUrl.origin + tokenUrl.pathname).toBe('https://auth.mirror.example.com/token');
      expect(tokenUrl.searchParams.get('service')).toBe('mirror');
      expect(tokenUrl.searchParams.get('scope')).toBe('repository:library/nginx:pull');
      expect(tokenCall.headers.Authorization).toBeUndefined();
      expect(tokenCall.auth).toBeUndefined();
      expect(axiosMock.mock.calls[2][0].headers.Authorization).toBe('Bearer anon-token');
    });

    test('accepts access_token as the token field', async () => {
      axiosMock
        .mockRejectedValueOnce(httpError(401, challenge))
        .mockResolvedValueOnce({ status: 200, headers: {}, data: { access_token: 'other' } })
        .mockResolvedValueOnce({ status: 200, headers: {}, data: {} });

      await fetchFromRegistryMirrors(request());

      expect(axiosMock.mock.calls[2][0].headers.Authorization).toBe('Bearer other');
    });

    test('falls back when the token exchange fails', async () => {
      axiosMock
        .mockRejectedValueOnce(httpError(401, challenge))
        .mockRejectedValueOnce(httpError(401));

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(2);
    });

    test('falls back when the 401 has no usable Bearer challenge', async () => {
      axiosMock.mockRejectedValueOnce(httpError(401, { 'www-authenticate': 'Basic realm="x"' }));

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });

    test('does not follow a realm that is not http(s)', async () => {
      axiosMock.mockRejectedValueOnce(
        httpError(401, { 'www-authenticate': 'Bearer realm="file:///etc/passwd"' }),
      );

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });

    test('falls back without a token exchange when the 401 sends no challenge', async () => {
      axiosMock.mockRejectedValueOnce(httpError(401));

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });

    test('falls back when the challenge realm is not a URL', async () => {
      axiosMock.mockRejectedValueOnce(
        httpError(401, { 'www-authenticate': 'Bearer realm="not a url"' }),
      );

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(1);
    });

    test('asks a realm with no service or scope for a token with no query', async () => {
      axiosMock
        .mockRejectedValueOnce(
          httpError(401, {
            'www-authenticate': 'Bearer realm="https://auth.mirror.example.com/token"',
          }),
        )
        .mockResolvedValueOnce({ status: 200, headers: {}, data: { token: 'anon-token' } })
        .mockResolvedValueOnce({ status: 200, headers: {}, data: { tags: ['3'] } });

      const response = await fetchFromRegistryMirrors(request());

      expect(response?.data).toEqual({ tags: ['3'] });
      expect(axiosMock.mock.calls[1][0].url).toBe('https://auth.mirror.example.com/token');
    });

    test.each([
      ['no token field', {}],
      ['an empty token', { token: '' }],
      ['a token that is not a string', { token: 42 }],
    ])('does not retry the mirror when the token answer has %s', async (_name, data) => {
      axiosMock
        .mockRejectedValueOnce(httpError(401, challenge))
        .mockResolvedValueOnce({ status: 200, headers: {}, data });

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
      expect(axiosMock).toHaveBeenCalledTimes(2);
    });

    test('falls back when the retry with the token is still refused', async () => {
      axiosMock
        .mockRejectedValueOnce(httpError(401, challenge))
        .mockResolvedValueOnce({ status: 200, headers: {}, data: { token: 't' } })
        .mockRejectedValueOnce(httpError(403));

      await expect(fetchFromRegistryMirrors(request())).resolves.toBeUndefined();
    });
  });

  describe('digest handling', () => {
    const head = (overrides: Partial<MirrorRequest> = {}) =>
      request({
        method: 'head',
        pathAndQuery: `/v2/library/nginx/manifests/${DIGEST}`,
        accept: 'application/vnd.oci.image.manifest.v1+json',
        expectedDigest: DIGEST,
        ...overrides,
      });

    test('returns a HEAD response carrying the matching Docker-Content-Digest', async () => {
      axiosMock.mockResolvedValueOnce({
        status: 200,
        headers: { 'docker-content-digest': DIGEST },
        data: '',
      });

      const response = await fetchFromRegistryMirrors(head());

      expect(response?.headers['docker-content-digest']).toBe(DIGEST);
      expect(axiosMock.mock.calls[0][0].method).toBe('head');
    });

    test('rejects a HEAD response without a Docker-Content-Digest header', async () => {
      axiosMock.mockResolvedValueOnce({ status: 200, headers: {}, data: '' });

      await expect(fetchFromRegistryMirrors(head())).resolves.toBeUndefined();
    });

    test('rejects a HEAD response whose digest header is malformed', async () => {
      axiosMock.mockResolvedValueOnce({
        status: 200,
        headers: { 'docker-content-digest': 'sha256:short' },
        data: '',
      });

      await expect(fetchFromRegistryMirrors(head())).resolves.toBeUndefined();
    });

    test('rejects a digest that differs from the one the request named', async () => {
      axiosMock.mockResolvedValueOnce({
        status: 200,
        headers: { 'docker-content-digest': OTHER_DIGEST },
        data: '',
      });

      await expect(fetchFromRegistryMirrors(head())).resolves.toBeUndefined();
    });

    test('accepts a HEAD by tag and returns the mirror digest header as is', async () => {
      axiosMock.mockResolvedValueOnce({
        status: 200,
        headers: { 'docker-content-digest': OTHER_DIGEST },
        data: '',
      });

      const response = await fetchFromRegistryMirrors(
        head({ pathAndQuery: '/v2/library/nginx/manifests/latest', expectedDigest: undefined }),
      );

      expect(response?.headers['docker-content-digest']).toBe(OTHER_DIGEST);
    });

    test('a digest rejection does not count toward backoff', async () => {
      axiosMock.mockResolvedValue({ status: 200, headers: {}, data: '' });

      for (let i = 0; i < 5; i += 1) {
        await fetchFromRegistryMirrors(head());
      }

      expect(axiosMock).toHaveBeenCalledTimes(5);
    });

    test('a GET by digest with no digest header is accepted', async () => {
      axiosMock.mockResolvedValueOnce({ status: 200, headers: {}, data: { schemaVersion: 2 } });

      const response = await fetchFromRegistryMirrors(
        head({ method: 'get', accept: 'application/json' }),
      );

      expect(response?.data).toEqual({ schemaVersion: 2 });
    });
  });
});

describe('mirror tag lists', () => {
  beforeEach(() => {
    axiosMock.mockReset();
    resetRegistryMirrorHealth();
  });

  test.each([
    ['an HTML page', '<html></html>'],
    ['an error envelope', { errors: [{ code: 'UNAVAILABLE' }] }],
  ])('falls back when a mirror answers a tag list with %s', async (_label, data) => {
    axiosMock
      .mockResolvedValueOnce({ status: 200, headers: {}, data })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: { tags: ['2'] } });

    const response = await fetchFromRegistryMirrors(
      request({ mirrors: ['https://mirror-a.example.com', 'https://mirror-b.example.com'] }),
    );

    expect(response?.data).toEqual({ tags: ['2'] });
  });

  test('does not check a manifest body as a tag list', async () => {
    axiosMock.mockResolvedValueOnce({ status: 200, headers: {}, data: 'raw manifest' });

    const response = await fetchFromRegistryMirrors(
      request({ pathAndQuery: '/v2/library/nginx/manifests/latest' }),
    );

    expect(response?.data).toBe('raw manifest');
  });
});
