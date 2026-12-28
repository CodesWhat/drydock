import type { Request } from 'express';
import {
  DISTRIBUTION_EVENTS_CONTENT_TYPES,
  isDistributionEventsRequest,
  isJsonRequestBody,
} from './distribution-content-type.js';

/** `envelopeResult` is what `req.is([...envelope types])` returns; plain `req.is('application/json')` is `jsonResult`. */
function createRequest(
  path: unknown,
  envelopeResult: string | false | null = false,
  jsonResult: string | false | null = false,
): Request {
  const is = vi.fn((type: string | string[]) =>
    Array.isArray(type) ? envelopeResult : jsonResult,
  );
  return { path, is } as unknown as Request;
}

describe('distribution content type', () => {
  test('lists the v1 and v2 Distribution events media types', () => {
    expect(DISTRIBUTION_EVENTS_CONTENT_TYPES).toStrictEqual([
      'application/vnd.docker.distribution.events.v1+json',
      'application/vnd.docker.distribution.events.v2+json',
    ]);
  });

  describe('isDistributionEventsRequest', () => {
    test.each([
      '/webhooks/registry',
      '/webhooks/registry/',
      '/webhooks/registry/distribution',
      '/webhooks/registry/distribution/some-secret',
    ])('accepts the envelope media type on %s', (path) => {
      const req = createRequest(path, DISTRIBUTION_EVENTS_CONTENT_TYPES[1]);
      expect(isDistributionEventsRequest(req)).toBe(true);
      expect(req.is).toHaveBeenCalledWith(DISTRIBUTION_EVENTS_CONTENT_TYPES);
    });

    test.each([
      '/webhooks/registryx',
      '/webhooks',
      '/containers',
      '/v1/webhooks/registry',
      '/auth/webhooks/registry',
    ])('refuses the envelope media type on %s', (path) => {
      const req = createRequest(path, DISTRIBUTION_EVENTS_CONTENT_TYPES[0]);
      expect(isDistributionEventsRequest(req)).toBe(false);
      expect(req.is).not.toHaveBeenCalled();
    });

    test('refuses a registry webhook request with another content type', () => {
      expect(isDistributionEventsRequest(createRequest('/webhooks/registry', false))).toBe(false);
      expect(isDistributionEventsRequest(createRequest('/webhooks/registry', null))).toBe(false);
    });

    test('refuses a request with no path', () => {
      expect(isDistributionEventsRequest(createRequest(undefined, 'x'))).toBe(false);
    });
  });

  describe('isJsonRequestBody', () => {
    test('accepts application/json on any route', () => {
      const req = createRequest('/containers', false, 'application/json');
      expect(isJsonRequestBody(req)).toBe(true);
      expect(req.is).toHaveBeenCalledWith('application/json');
    });

    test('accepts the envelope media type on registry webhooks only', () => {
      const envelope = DISTRIBUTION_EVENTS_CONTENT_TYPES[0];
      expect(isJsonRequestBody(createRequest('/webhooks/registry/distribution', envelope))).toBe(
        true,
      );
      expect(isJsonRequestBody(createRequest('/containers', envelope))).toBe(false);
    });

    test('refuses other content types', () => {
      expect(isJsonRequestBody(createRequest('/webhooks/registry', false))).toBe(false);
    });
  });
});
