import { extractCollectionData, readJsonResponse } from '@/utils/api';

function fakeResponse(
  contentType: string | null,
  overrides: Record<string, unknown> = {},
): Response {
  return {
    headers: { get: () => contentType },
    json: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  } as unknown as Response;
}

function bodyOnlyResponse(contentType: string, body: string): Response {
  return fakeResponse(contentType, {
    clone: undefined,
    bodyUsed: false,
    text: vi.fn().mockResolvedValue(body),
  });
}

describe('api mutation guards', () => {
  describe('JSON content type detection', () => {
    it.each([
      'json',
      'application/json',
      'application/problem+json',
      'application/json; charset=utf-8',
      'application/json charset=utf-8',
    ])('accepts %s as JSON', async (contentType) => {
      await expect(readJsonResponse(fakeResponse(contentType), 'Test API')).resolves.toEqual({
        ok: true,
      });
    });

    it('rejects a type that only starts with json', async () => {
      await expect(readJsonResponse(fakeResponse('application/jsonp'), 'Test API')).rejects.toThrow(
        'Test API returned application/jsonp instead of JSON.',
      );
    });

    it('rejects json that is not at a path boundary', async () => {
      await expect(readJsonResponse(fakeResponse('xjson'), 'Test API')).rejects.toThrow(
        'Test API returned xjson instead of JSON.',
      );
    });
  });

  describe('HTML detection from the body preview', () => {
    const htmlError = 'Test API returned HTML instead of JSON';

    it.each([
      '<!doctype html><html></html>',
      '   \n<!doctype html>',
      '<!doctype html>',
      '<!DOCTYPE   html>',
      '<html>',
      '  \n<html>',
      '<html lang="en">',
    ])('treats a text/plain body of %j as HTML', async (body) => {
      await expect(
        readJsonResponse(bodyOnlyResponse('text/plain', body), 'Test API'),
      ).rejects.toThrow(htmlError);
    });

    it.each(['x <!doctype html>', '<!doctypehtml>', '<htmlx>', 'x <html>', '<!doctype  x>'])(
      'does not treat a text/plain body of %j as HTML',
      async (body) => {
        await expect(
          readJsonResponse(bodyOnlyResponse('text/plain', body), 'Test API'),
        ).rejects.toThrow('Test API returned text/plain instead of JSON.');
      },
    );
  });

  describe('response preview reading', () => {
    it('reads the preview from a clone so the original body stays unread', async () => {
      const text = vi.fn();
      const response = fakeResponse('text/plain', {
        clone: () => ({ text: async () => '<html>' }),
        text,
      });

      await expect(readJsonResponse(response, 'Test API')).rejects.toThrow(
        'Test API returned HTML instead of JSON',
      );
      expect(text).not.toHaveBeenCalled();
    });

    it('reads the preview from a clone even when the body is already used', async () => {
      const response = fakeResponse('text/plain', {
        bodyUsed: true,
        clone: () => ({ text: async () => '<!doctype html>' }),
      });

      await expect(readJsonResponse(response, 'Test API')).rejects.toThrow(
        'Test API returned HTML instead of JSON',
      );
    });

    it('falls back to the response text when clone is unavailable', async () => {
      const response = bodyOnlyResponse('text/plain', '<html>');

      await expect(readJsonResponse(response, 'Test API')).rejects.toThrow(
        'Test API returned HTML instead of JSON',
      );
    });

    it('only inspects the first 120 characters of a cloned body', async () => {
      const body = `${' '.repeat(120)}<html>`;
      const response = fakeResponse('text/plain', {
        clone: () => ({ text: async () => body }),
      });

      await expect(readJsonResponse(response, 'Test API')).rejects.toThrow(
        'Test API returned text/plain instead of JSON.',
      );
    });

    it('only inspects the first 120 characters of a directly read body', async () => {
      const response = bodyOnlyResponse('text/plain', `${' '.repeat(120)}<html>`);

      await expect(readJsonResponse(response, 'Test API')).rejects.toThrow(
        'Test API returned text/plain instead of JSON.',
      );
    });

    it('reports the content type when neither clone nor text is available', async () => {
      const response = fakeResponse('text/plain', { clone: undefined, bodyUsed: false });

      await expect(readJsonResponse(response, 'Test API')).rejects.toThrow(
        'Test API returned text/plain instead of JSON.',
      );
    });
  });

  describe('content-type header handling', () => {
    it('treats a whitespace-only content type as absent', async () => {
      await expect(readJsonResponse(fakeResponse('   '), 'Test API')).resolves.toEqual({
        ok: true,
      });
    });

    it('parses the body when the content-type header is missing', async () => {
      await expect(readJsonResponse(fakeResponse(null), 'Test API')).resolves.toEqual({
        ok: true,
      });
    });
  });

  describe('extractCollectionData payload type', () => {
    it('ignores a collection hung off a non-object payload', () => {
      const payload = Object.assign(() => undefined, { data: [{ id: 'a' }] });

      expect(extractCollectionData(payload)).toEqual([]);
    });
  });
});
