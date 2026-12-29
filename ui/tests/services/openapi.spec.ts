import {
  getOpenApiDocument,
  MAX_TRY_IT_BODY_CHARS,
  sendTryItRequest,
  TRY_IT_TIMEOUT_MS,
} from '@/services/openapi';
import { makeOpenApiFixture } from '../helpers/openapi-fixture';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('getOpenApiDocument', () => {
  it('fetches the served document with the session credentials', async () => {
    const doc = makeOpenApiFixture();
    fetchMock.mockResolvedValue(Response.json(doc));

    const result = await getOpenApiDocument();

    expect(fetchMock).toHaveBeenCalledWith('/api/v1/openapi.json', { credentials: 'include' });
    expect(result).toEqual(doc);
  });

  it('throws with the HTTP status when the request is rejected', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 503 }));

    await expect(getOpenApiDocument()).rejects.toThrow(
      'Failed to load the API document (HTTP 503)',
    );
  });

  it.each([
    ['null', null],
    ['an object without paths', { openapi: '3.1.0' }],
    ['a string', 'not a document'],
    ['paths that are not an object', { paths: 'x' }],
  ])('rejects %s as not an OpenAPI document', async (_label, body) => {
    fetchMock.mockResolvedValue(Response.json(body));

    await expect(getOpenApiDocument()).rejects.toThrow(
      'The server returned something that is not an OpenAPI document',
    );
  });

  it('rejects an HTML response through the shared JSON reader', async () => {
    fetchMock.mockResolvedValue(
      new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html' } }),
    );

    await expect(getOpenApiDocument()).rejects.toThrow();
  });
});

describe('sendTryItRequest', () => {
  it('sends a GET with the session credentials and pretty-prints JSON', async () => {
    fetchMock.mockResolvedValue(
      new Response('{"name":"drydock","version":"1.0.0"}', {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
      }),
    );

    const result = await sendTryItRequest('/api/v1/app');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/app');
    expect(init).toMatchObject({
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({
      status: 200,
      statusText: 'OK',
      ok: true,
      body: '{\n  "name": "drydock",\n  "version": "1.0.0"\n}',
      truncated: false,
    });
  });

  it('keeps a non-JSON body as it came', async () => {
    fetchMock.mockResolvedValue(new Response('plain text', { status: 200 }));

    expect((await sendTryItRequest('/api/v1/x')).body).toBe('plain text');
  });

  it('returns an error status as a result, not a throw', async () => {
    fetchMock.mockResolvedValue(
      new Response('{"error":"nope","code":"not-found"}', { status: 404, statusText: 'Not Found' }),
    );

    const result = await sendTryItRequest('/api/v1/containers/missing');

    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.body).toContain('"code": "not-found"');
  });

  it('cuts a body past the display limit and says so', async () => {
    fetchMock.mockResolvedValue(new Response('x'.repeat(MAX_TRY_IT_BODY_CHARS + 10)));

    const result = await sendTryItRequest('/api/v1/big');

    expect(result.truncated).toBe(true);
    expect(result.body).toHaveLength(MAX_TRY_IT_BODY_CHARS);
  });

  it.each(['//evil.example/api', 'https://evil.example/api', 'api/v1/app'])(
    'refuses %s, which is not a same-origin path',
    async (url) => {
      await expect(sendTryItRequest(url)).rejects.toThrow('Requests can only go to this server');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('abandons a request that never answers and clears its timer when it does', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

    const pending = sendTryItRequest('/api/v1/events');
    const assertion = expect(pending).rejects.toThrow('aborted');
    await vi.advanceTimersByTimeAsync(TRY_IT_TIMEOUT_MS);
    await assertion;

    fetchMock.mockResolvedValue(new Response('{}'));
    await sendTryItRequest('/api/v1/app');
    expect(vi.getTimerCount()).toBe(0);
  });
});
