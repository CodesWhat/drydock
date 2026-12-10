import { i18n } from '@/boot/i18n';
import { listPortwingKeys, registerPortwingKey, revokePortwingKey } from '@/services/portwing-key';
import { ApiError } from '@/utils/error';

const BASE = '/api/v1/portwing/keys';

function stubFetch(response: Response) {
  const mock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', mock);
  return mock;
}

async function caught(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('expected the call to reject');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('portwing key service mutation guards', () => {
  describe('authorization failures', () => {
    it.each([401, 403])(
      'maps %i to the localized forbidden message without reading the body',
      async (status) => {
        const response = Response.json({ error: 'server says something else' }, { status });
        const json = vi.spyOn(response, 'json');
        stubFetch(response);
        const error = await caught(listPortwingKeys());
        expect(error).toBeInstanceOf(ApiError);
        expect(error.status).toBe(status);
        expect(error.message).not.toContain('server says something else');
        expect(error.message).not.toContain('HTTP');
        expect(json).not.toHaveBeenCalled();
      },
    );

    it('uses the translated forbidden text', async () => {
      stubFetch(new Response('{}', { status: 403 }));
      const error = await caught(listPortwingKeys());
      const expected = i18n.global.t('agentsView.edgeKeys.forbidden');
      expect(expected.length).toBeGreaterThan(0);
      expect(expected).not.toBe('agentsView.edgeKeys.forbidden');
      expect(error.message).toBe(expected);
    });

    it.each([400, 404, 409, 500])('does not treat %i as forbidden', async (status) => {
      stubFetch(Response.json({ error: 'custom failure' }, { status }));
      const error = await caught(listPortwingKeys());
      expect(error.status).toBe(status);
      expect(error.message).toBe('custom failure');
    });
  });

  describe('error message selection', () => {
    it('uses a non-empty server error string verbatim', async () => {
      stubFetch(Response.json({ error: 'key already registered' }, { status: 409 }));
      const error = await caught(registerPortwingKey({ pubkeyBase64: 'k', label: 'l' }));
      expect(error.message).toBe('key already registered');
      expect(error.status).toBe(409);
    });

    it.each([
      ['an empty error string', { error: '' }],
      ['a whitespace-only error string', { error: '   ' }],
      ['a numeric error', { error: 42 }],
      ['an object error', { error: { message: 'nested' } }],
      ['a missing error key', { message: 'wrong key' }],
      ['a null body', null],
      ['a string body', 'plain'],
      ['an array body', ['x']],
    ])('falls back to the localized message with the status for %s', async (_label, body) => {
      stubFetch(Response.json(body, { status: 422 }));
      const error = await caught(listPortwingKeys());
      expect(error.status).toBe(422);
      expect(error.message).toMatch(/\(HTTP 422\)$/);
      expect(error.message).not.toBe('(HTTP 422)');
      expect(error.message).not.toContain('plain');
      expect(error.message).not.toContain('nested');
    });

    it('falls back when the body is not JSON', async () => {
      stubFetch(new Response('<html>bad gateway</html>', { status: 502 }));
      const error = await caught(listPortwingKeys());
      expect(error.status).toBe(502);
      expect(error.message).toMatch(/\(HTTP 502\)$/);
      expect(error.message).not.toContain('bad gateway');
    });

    it.each([
      ['list', 'agentsView.edgeKeys.loadError'],
      ['register', 'agentsView.edgeKeys.errors.register'],
      ['revoke', 'agentsView.edgeKeys.errors.revoke'],
    ])('uses the translated %s fallback text', async (operation, key) => {
      stubFetch(new Response('{}', { status: 500 }));
      const call =
        operation === 'list'
          ? listPortwingKeys()
          : operation === 'register'
            ? registerPortwingKey({ pubkeyBase64: 'k', label: 'l' })
            : revokePortwingKey('abc');
      const error = await caught(call);
      const text = i18n.global.t(key);
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toBe(key);
      expect(error.message).toBe(`${text} (HTTP 500)`);
    });

    it('names the resource when a success response is not JSON', async () => {
      const html = () =>
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      stubFetch(html());
      await expect(listPortwingKeys()).rejects.toThrow('Portwing keys');
      stubFetch(html());
      await expect(registerPortwingKey({ pubkeyBase64: 'k', label: 'l' })).rejects.toThrow(
        'Portwing keys',
      );
    });

    it('uses a different fallback prefix for each operation', async () => {
      stubFetch(new Response('{}', { status: 500 }));
      const list = await caught(listPortwingKeys());
      stubFetch(new Response('{}', { status: 500 }));
      const register = await caught(registerPortwingKey({ pubkeyBase64: 'k', label: 'l' }));
      stubFetch(new Response('{}', { status: 500 }));
      const revoke = await caught(revokePortwingKey('abc'));
      const prefixes = [list, register, revoke].map((error) =>
        error.message.replace(/ \(HTTP 500\)$/, ''),
      );
      for (const prefix of prefixes) expect(prefix.length).toBeGreaterThan(0);
      expect(new Set(prefixes).size).toBe(3);
    });
  });

  describe('requests', () => {
    it('lists with credentials included and no other options', async () => {
      const mock = stubFetch(Response.json([]));
      await listPortwingKeys();
      expect(mock).toHaveBeenCalledTimes(1);
      expect(mock).toHaveBeenCalledWith(BASE, { credentials: 'include' });
    });

    it('returns an empty list for non-array bodies', async () => {
      for (const body of [null, 'x', 7, { keys: [] }]) {
        stubFetch(Response.json(body));
        await expect(listPortwingKeys()).resolves.toEqual([]);
      }
    });

    it('registers with the exact JSON body and returns the created key', async () => {
      const created = { keyId: 'k1', label: 'edge', createdAt: '2026-06-15T00:00:00.000Z' };
      const mock = stubFetch(Response.json(created, { status: 201 }));
      const input = { pubkeyBase64: 'AAAA', label: 'edge' };
      await expect(registerPortwingKey(input)).resolves.toEqual(created);
      expect(mock).toHaveBeenCalledWith(BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: '{"pubkeyBase64":"AAAA","label":"edge"}',
      });
    });

    it('does not retry or fall through after a failed registration', async () => {
      const mock = stubFetch(Response.json({ error: 'bad key' }, { status: 400 }));
      await expect(registerPortwingKey({ pubkeyBase64: '', label: '' })).rejects.toThrow('bad key');
      expect(mock).toHaveBeenCalledTimes(1);
    });

    it('revokes by encoding the key id into the path', async () => {
      const mock = stubFetch(new Response(null, { status: 204 }));
      await expect(revokePortwingKey('a/b c?d#e')).resolves.toBeUndefined();
      expect(mock).toHaveBeenCalledWith(`${BASE}/a%2Fb%20c%3Fd%23e`, {
        method: 'DELETE',
        credentials: 'include',
      });
    });

    it('rejects a failed revoke with the server error and status', async () => {
      stubFetch(Response.json({ error: 'no such key' }, { status: 404 }));
      const error = await caught(revokePortwingKey('missing'));
      expect(error.message).toBe('no such key');
      expect(error.status).toBe(404);
    });

    it('rejects an unauthorized revoke as forbidden', async () => {
      stubFetch(new Response(null, { status: 401 }));
      const error = await caught(revokePortwingKey('k'));
      expect(error.status).toBe(401);
    });
  });
});
