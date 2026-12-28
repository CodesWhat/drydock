import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockFindBundledIconPath } = vi.hoisted(() => ({
  mockFindBundledIconPath: vi.fn(),
}));

vi.mock('./storage.js', () => ({
  findBundledIconPath: mockFindBundledIconPath,
}));

import { sendCachedIcon, sendMissingIconResponse, shouldServeImageFallback } from './response.js';

function createResponse() {
  return {
    set: vi.fn().mockReturnThis(),
    type: vi.fn().mockReturnThis(),
    sendFile: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  };
}

const requestWith = (headers: Record<string, string | string[]>) => ({ headers }) as never;

describe('icons/response mutants', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockFindBundledIconPath.mockResolvedValue(null);
  });

  describe('sendCachedIcon', () => {
    test('does not attach the svg content security policy to a raster icon', () => {
      const res = createResponse();
      sendCachedIcon(res as never, '/store/icons/simple/docker.png', 'image/png');
      expect(res.set).toHaveBeenCalledTimes(2);
      expect(res.set).not.toHaveBeenCalledWith('Content-Security-Policy', expect.anything());
      expect(res.type).toHaveBeenCalledWith('image/png');
    });

    test('matches the svg content type case-insensitively', () => {
      const res = createResponse();
      sendCachedIcon(res as never, '/store/icons/simple/docker.svg', 'IMAGE/SVG+XML');
      expect(res.set).toHaveBeenCalledWith('Content-Security-Policy', expect.any(String));
    });
  });

  describe('shouldServeImageFallback', () => {
    test('is false for a request with no headers object', () => {
      expect(shouldServeImageFallback({} as never)).toBe(false);
    });

    test('is false for a missing request', () => {
      expect(shouldServeImageFallback(undefined as never)).toBe(false);
    });

    test('is false for an empty headers object', () => {
      expect(shouldServeImageFallback(requestWith({}))).toBe(false);
    });

    test('is true for an image fetch destination, in any case', () => {
      expect(shouldServeImageFallback(requestWith({ 'sec-fetch-dest': 'image' }))).toBe(true);
      expect(shouldServeImageFallback(requestWith({ 'sec-fetch-dest': 'IMAGE' }))).toBe(true);
    });

    test('is false for a non-image fetch destination without an image accept header', () => {
      expect(shouldServeImageFallback(requestWith({ 'sec-fetch-dest': 'document' }))).toBe(false);
      expect(
        shouldServeImageFallback(
          requestWith({ 'sec-fetch-dest': 'document', accept: 'text/html' }),
        ),
      ).toBe(false);
    });

    test('a non-image fetch destination still falls through to an image accept header', () => {
      expect(
        shouldServeImageFallback(requestWith({ 'sec-fetch-dest': 'empty', accept: 'image/png' })),
      ).toBe(true);
    });

    test('joins a repeated fetch destination header with commas', () => {
      expect(shouldServeImageFallback(requestWith({ 'sec-fetch-dest': ['', 'image'] }))).toBe(
        false,
      );
      expect(shouldServeImageFallback(requestWith({ 'sec-fetch-dest': ['image'] }))).toBe(true);
    });

    test('matches an image accept header in any case', () => {
      expect(shouldServeImageFallback(requestWith({ accept: 'IMAGE/WEBP,*/*' }))).toBe(true);
    });

    test('rejects an accept header without an image type', () => {
      expect(shouldServeImageFallback(requestWith({ accept: 'text/html' }))).toBe(false);
    });

    test('joins a repeated accept header with commas', () => {
      expect(shouldServeImageFallback(requestWith({ accept: ['text/image', '/x'] }))).toBe(false);
      expect(shouldServeImageFallback(requestWith({ accept: ['text/html', 'image/png'] }))).toBe(
        true,
      );
    });
  });

  describe('sendMissingIconResponse', () => {
    test('serves no fallback and answers 404 when the request is not an image request', async () => {
      const res = createResponse();
      mockFindBundledIconPath.mockResolvedValue('/bundled/docker.png');
      await sendMissingIconResponse({
        req: requestWith({ accept: 'text/html' }),
        res: res as never,
        errorMessage: 'gone',
      });
      expect(mockFindBundledIconPath).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'gone',
        fallbackIcon: 'fab fa-docker',
        code: 'not-found',
      });
      expect(res.sendFile).not.toHaveBeenCalled();
    });

    test('serves the bundled fallback uncached for an image request', async () => {
      const res = createResponse();
      mockFindBundledIconPath.mockResolvedValue('/bundled/selfhst/docker.png');
      await sendMissingIconResponse({
        req: requestWith({ 'sec-fetch-dest': 'image' }),
        res: res as never,
        errorMessage: 'gone',
      });
      expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
      expect(res.sendFile).toHaveBeenCalledWith('docker.png', { root: '/bundled/selfhst' });
      expect(res.status).not.toHaveBeenCalled();
    });

    test('answers 404 when an image request has no bundled fallback', async () => {
      const res = createResponse();
      await sendMissingIconResponse({
        req: requestWith({ 'sec-fetch-dest': 'image' }),
        res: res as never,
        errorMessage: 'gone',
      });
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.sendFile).not.toHaveBeenCalled();
    });
  });
});
