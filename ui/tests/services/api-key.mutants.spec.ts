import { createApiKey, listApiKeys, revokeApiKey } from '@/services/api-key';

function okJson(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => body,
  } as unknown as Response;
}

function brokenJson() {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => {
      throw new SyntaxError('bad json');
    },
  } as unknown as Response;
}

describe('api key service mutant guards', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns an empty page when the list body is null', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson(null));

    await expect(listApiKeys()).resolves.toStrictEqual({ data: [], total: 0, hasMore: false });
  });

  it('names the API keys endpoint when a success body is not valid JSON', async () => {
    vi.mocked(fetch).mockResolvedValue(brokenJson());
    await expect(listApiKeys()).rejects.toThrow('API keys returned invalid JSON.');

    vi.mocked(fetch).mockResolvedValue(brokenJson());
    await expect(createApiKey({ name: 'k', scopes: [] })).rejects.toThrow(
      'API keys returned invalid JSON.',
    );

    vi.mocked(fetch).mockResolvedValue(brokenJson());
    await expect(revokeApiKey('abc')).rejects.toThrow('API keys returned invalid JSON.');
  });
});
