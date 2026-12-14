import axios from 'axios';
import { getVersion } from '../configuration/index.js';
import log from '../log/index.js';
import BaseRegistry from './BaseRegistry.js';
import Registry from './Registry.js';

vi.mock('axios');
vi.mock('./http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('./token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

const USER_AGENT = `Drydock/${getVersion()}`;
const image = { name: 'library/nginx' } as any;

function sentHeaders(): Record<string, unknown> {
  return (vi.mocked(axios) as any).mock.calls[0][0].headers;
}

describe('registry User-Agent', () => {
  beforeEach(() => {
    vi.mocked(axios).mockReset();
    (vi.mocked(axios) as any).mockResolvedValue({ status: 200, headers: {}, data: {} });
  });

  test('the generic v2 API call identifies Drydock', async () => {
    const registry = new Registry();
    registry.log = log;

    await registry.callRegistry({ image, url: 'https://registry.example.com/v2/x' });

    expect(sentHeaders()).toEqual({ Accept: 'application/json', 'User-Agent': USER_AGENT });
  });

  test('a basic-auth call keeps its Authorization header next to the User-Agent', async () => {
    class BasicRegistry extends BaseRegistry {
      async authenticate(_image, requestOptions) {
        return this.authenticateBasic(requestOptions, 'dXNlcjpwYXNz');
      }
    }
    const registry = new BasicRegistry();
    registry.log = log;

    await registry.callRegistry({ image, url: 'https://registry.example.com/v2/x' });

    expect(sentHeaders()).toEqual({
      Accept: 'application/json',
      Authorization: 'Basic dXNlcjpwYXNz',
      'User-Agent': USER_AGENT,
    });
  });

  test('a User-Agent the request already carries is kept, whatever its casing', async () => {
    class CustomAgentRegistry extends Registry {
      async authenticate(_image, requestOptions) {
        return {
          ...requestOptions,
          headers: { ...requestOptions.headers, 'user-agent': 'provider-agent/1' },
        };
      }
    }
    const registry = new CustomAgentRegistry();
    registry.log = log;

    await registry.callRegistry({ image, url: 'https://registry.example.com/v2/x' });

    const headers = sentHeaders();
    expect(headers['user-agent']).toBe('provider-agent/1');
    expect(headers['User-Agent']).toBeUndefined();
  });
});
