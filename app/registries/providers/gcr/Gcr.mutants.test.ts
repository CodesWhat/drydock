import { beforeEach, describe, expect, test, vi } from 'vitest';
import Gcr from './Gcr.js';

// Test fixture credentials - not real secrets
const TEST_CLIENT_EMAIL = 'robot@example.test';
const TEST_PRIVATE_KEY = ['fixture', 'private', 'key'].join('-');

vi.mock('axios', () => ({
  default: vi.fn().mockImplementation(() => ({
    data: { token: 'xxxxx' },
  })),
}));

vi.mock('../../http-retry.js', () => ({
  withRetry: vi.fn(async (requestFn) => requestFn()),
}));
vi.mock('../../token-bucket.js', () => ({
  acquireToken: vi.fn(() => Promise.resolve()),
  getBucketForUrl: vi.fn(() => ({ key: 'mock-host', ratePerSec: 10, burst: 10 })),
}));

type TokenExtractor = (response: { data?: Record<string, unknown> }) => unknown;

function bearerOptions(gcr: Gcr) {
  return (
    gcr as unknown as {
      getBearerChallengeAuthOptions: () => {
        credentials: string | undefined;
        tokenExtractor: TokenExtractor;
        tokenFailureMessage: string;
      };
    }
  ).getBearerChallengeAuthOptions();
}

let gcr: Gcr;

beforeEach(() => {
  vi.clearAllMocks();
  gcr = new Gcr();
  gcr.type = 'gcr';
  gcr.name = 'private';
  gcr.configuration = {
    clientemail: TEST_CLIENT_EMAIL,
    privatekey: TEST_PRIVATE_KEY,
  };
});

describe('Gcr mutants', () => {
  describe('configuration schema', () => {
    test('accepts an empty string for anonymous access', () => {
      expect(() => gcr.validateConfiguration('')).not.toThrow();
      expect(() => gcr.validateConfiguration(42 as never)).toThrow();
    });

    test('accepts a service account with both fields and rejects one with only a key', () => {
      expect(
        gcr.validateConfiguration({ clientemail: TEST_CLIENT_EMAIL, privatekey: TEST_PRIVATE_KEY }),
      ).toStrictEqual({ clientemail: TEST_CLIENT_EMAIL, privatekey: TEST_PRIVATE_KEY });
      expect(() => gcr.validateConfiguration({ privatekey: TEST_PRIVATE_KEY })).toThrow();
    });
  });

  describe('bearer challenge options', () => {
    test('encode the service account as a _json_key basic credential', () => {
      const expected = Buffer.from(
        `_json_key:${JSON.stringify({
          client_email: TEST_CLIENT_EMAIL,
          private_key: TEST_PRIVATE_KEY,
        })}`,
      ).toString('base64');
      expect(bearerOptions(gcr).credentials).toBe(expected);
    });

    test('have no credentials without a client email', () => {
      gcr.configuration = {};
      expect(bearerOptions(gcr).credentials).toBeUndefined();
    });

    test('name the registry in the token failure message', () => {
      expect(bearerOptions(gcr).tokenFailureMessage).toBe(
        'Unable to authenticate registry gcr.private: GCR token endpoint response does not contain token',
      );
    });

    test('extract the token field, then access_token, from the response data', () => {
      const { tokenExtractor } = bearerOptions(gcr);
      expect(tokenExtractor({ data: { token: 'tok' } })).toBe('tok');
      expect(tokenExtractor({ data: { access_token: 'acc' } })).toBe('acc');
      expect(tokenExtractor({ data: { token: 'tok', access_token: 'acc' } })).toBe('tok');
      expect(tokenExtractor({ data: { token: '', access_token: 'acc' } })).toBe('acc');
    });

    test('extract nothing from a response without data', () => {
      const { tokenExtractor } = bearerOptions(gcr);
      expect(tokenExtractor({})).toBeUndefined();
      expect(tokenExtractor({ data: {} })).toBeUndefined();
    });
  });

  describe('authenticate', () => {
    test('names the registry when the token endpoint response has no token', async () => {
      const { default: axios } = await import('axios');
      (axios as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({ data: {} }));
      await expect(gcr.authenticate({ name: 'project/image' }, { headers: {} })).rejects.toThrow(
        'Unable to authenticate registry gcr.private: GCR token endpoint response does not contain token',
      );
    });

    test('accepts an access_token response', async () => {
      const { default: axios } = await import('axios');
      (axios as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({
        data: { access_token: 'from-access-token' },
      }));
      const result = await gcr.authenticate({ name: 'project/image' }, { headers: {} });
      expect(result.headers.Authorization).toBe('Bearer from-access-token');
    });

    test('anonymous access returns the options without any token request', async () => {
      const { default: axios } = await import('axios');
      gcr.configuration = {};
      const result = await gcr.authenticate({ name: 'project/image' }, { headers: {} });
      expect(result.headers.Authorization).toBeUndefined();
      expect(axios).not.toHaveBeenCalled();
    });
  });

  describe('getAuthPull', () => {
    test('needs both the client email and the private key', async () => {
      gcr.configuration = { clientemail: TEST_CLIENT_EMAIL };
      await expect(gcr.getAuthPull()).resolves.toBeUndefined();
      gcr.configuration = { privatekey: TEST_PRIVATE_KEY };
      await expect(gcr.getAuthPull()).resolves.toBeUndefined();
    });

    test('returns the _json_key login with the service account document', async () => {
      await expect(gcr.getAuthPull()).resolves.toStrictEqual({
        username: '_json_key',
        password: JSON.stringify({
          client_email: TEST_CLIENT_EMAIL,
          private_key: TEST_PRIVATE_KEY,
        }),
      });
    });
  });
});
