import axios from 'axios';
import Hub from './Hub.js';

vi.mock('axios', () => ({ default: vi.fn() }));

// Pass-through withRetry; no-op acquireToken — unit tests don't need real retry/rate-limiting
vi.mock('../../http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

const mockedAxios = vi.mocked(axios) as unknown as ReturnType<typeof vi.fn>;

describe('Docker Hub registry mutation guards', () => {
  let hub;

  beforeEach(async () => {
    hub = new Hub();
    await hub.register('registry', 'hub', 'test', {});
    vi.clearAllMocks();
  });

  describe('init', () => {
    test('keeps a configured password when no token is configured', async () => {
      const hubWithPassword = new Hub();
      await hubWithPassword.register('registry', 'hub', 'test', {
        login: 'mydockerid',
        password: 'mypassword',
      });

      expect(hubWithPassword.configuration.password).toBe('mypassword');
      expect(hubWithPassword.configuration.url).toBe('https://registry-1.docker.io');
    });
  });

  describe('match', () => {
    test('treats a missing image as the Docker Hub default', () => {
      expect(hub.match(undefined)).toBe(true);
    });

    test('only strips the scheme at the start of the registry url', () => {
      expect(hub.match({ registry: { url: 'a.https://docker.io' } })).toBe(false);
    });

    test('only strips the /v2 suffix at the end of the registry url', () => {
      expect(hub.match({ registry: { url: 'evil/v2/.docker.io' } })).toBe(false);
      expect(hub.match({ registry: { url: 'https://docker.io/v2/' } })).toBe(true);
    });
  });

  describe('authenticate', () => {
    test('reports a missing token when the token endpoint answers without a body', async () => {
      mockedAxios.mockResolvedValue({});

      await expect(hub.authenticate({ name: 'library/nginx' }, { headers: {} })).rejects.toThrow(
        'Docker Hub token endpoint response does not contain token',
      );
    });
  });

  describe('getImageFullName', () => {
    test('leaves a hub-looking segment inside a private mirror reference untouched', () => {
      expect(
        hub.getImageFullName(
          { name: 'docker.io/app', registry: { url: 'myPrivateRegistry' } },
          '1.0',
        ),
      ).toBe('myPrivateRegistry/docker.io/app:1.0');
    });
  });

  describe('getImagePublishedAt', () => {
    test('looks up the image tag when no explicit tag is given', async () => {
      mockedAxios.mockResolvedValue({ data: { last_updated: '2026-03-01T12:34:56.000Z' } });

      await hub.getImagePublishedAt({ name: 'library/nginx', tag: { value: 'latest' } });

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://hub.docker.com/v2/repositories/library/nginx/tags/latest',
        }),
      );
    });

    test('falls back to the image tag when the explicit tag is empty', async () => {
      mockedAxios.mockResolvedValue({ data: { last_updated: '2026-03-01T12:34:56.000Z' } });

      await hub.getImagePublishedAt({ name: 'library/nginx', tag: { value: 'latest' } }, '');

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://hub.docker.com/v2/repositories/library/nginx/tags/latest',
        }),
      );
    });

    test('prefers the explicit tag over the image tag', async () => {
      mockedAxios.mockResolvedValue({ data: { last_updated: '2026-03-01T12:34:56.000Z' } });

      await hub.getImagePublishedAt({ name: 'library/nginx', tag: { value: 'latest' } }, '1.26.0');

      expect(mockedAxios).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://hub.docker.com/v2/repositories/library/nginx/tags/1.26.0',
        }),
      );
    });

    test('returns undefined without a request when the image has no tag at all', async () => {
      await expect(hub.getImagePublishedAt({ name: 'library/nginx' })).resolves.toBeUndefined();

      expect(mockedAxios).not.toHaveBeenCalled();
    });

    test('returns undefined without a request when the image name is empty', async () => {
      await expect(
        hub.getImagePublishedAt({ name: '', tag: { value: 'latest' } }),
      ).resolves.toBeUndefined();

      expect(mockedAxios).not.toHaveBeenCalled();
    });

    test('returns undefined when the metadata response has no body', async () => {
      mockedAxios.mockResolvedValue({});

      await expect(
        hub.getImagePublishedAt({ name: 'library/nginx', tag: { value: 'latest' } }),
      ).resolves.toBeUndefined();
    });
  });
});
