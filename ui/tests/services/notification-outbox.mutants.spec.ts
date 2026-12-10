import {
  deleteOutboxEntry,
  getOutboxEntries,
  retryOutboxEntry,
} from '@/services/notification-outbox';
import * as api from '@/utils/api';

vi.mock('@/utils/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/utils/api')>();
  return { ...original, readJsonResponse: vi.fn(original.readJsonResponse) };
});

function stub(response: Response) {
  const fetch = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const contexts = () => vi.mocked(api.readJsonResponse).mock.calls.map((call) => call[1]);

describe('notification-outbox mutants', () => {
  beforeEach(() => {
    vi.mocked(api.readJsonResponse).mockClear();
  });
  afterEach(() => vi.unstubAllGlobals());

  describe('request shape', () => {
    it('lists without a status filter and encodes a status filter', async () => {
      const fetch = stub(Response.json({ data: [], total: 0, counts: {} }));
      await getOutboxEntries();
      expect(fetch).toHaveBeenLastCalledWith('/api/v1/notifications/outbox', {
        credentials: 'include',
      });
      fetch.mockResolvedValue(Response.json({ data: [], total: 0, counts: {} }));
      await getOutboxEntries('dead-letter');
      expect(fetch).toHaveBeenLastCalledWith('/api/v1/notifications/outbox?status=dead-letter', {
        credentials: 'include',
      });
    });

    it('retries and deletes with an encoded id', async () => {
      const fetch = stub(Response.json({ id: 'a/b' }));
      await retryOutboxEntry('a/b c');
      expect(fetch).toHaveBeenLastCalledWith('/api/v1/notifications/outbox/a%2Fb%20c/retry', {
        method: 'POST',
        credentials: 'include',
      });
      fetch.mockResolvedValue(new Response(null, { status: 204 }));
      await expect(deleteOutboxEntry('a/b c')).resolves.toBeUndefined();
      expect(fetch).toHaveBeenLastCalledWith('/api/v1/notifications/outbox/a%2Fb%20c', {
        method: 'DELETE',
        credentials: 'include',
      });
    });
  });

  describe('JSON context labels', () => {
    it('labels a successful list read', async () => {
      stub(Response.json({ data: [], total: 0, counts: {} }));
      await getOutboxEntries();
      expect(contexts()).toEqual(['Outbox API']);
    });

    it('labels a successful retry read', async () => {
      stub(Response.json({ id: 'x' }));
      await retryOutboxEntry('x');
      expect(contexts()).toEqual(['Outbox retry API']);
    });

    it('labels the error envelope read for list, retry and delete', async () => {
      stub(Response.json({ error: 'bad' }, { status: 500 }));
      await expect(getOutboxEntries()).rejects.toThrow('bad');
      stub(Response.json({ error: 'bad' }, { status: 500 }));
      await expect(retryOutboxEntry('x')).rejects.toThrow('bad');
      stub(Response.json({ error: 'bad' }, { status: 500 }));
      await expect(deleteOutboxEntry('x')).rejects.toThrow('bad');
      expect(contexts()).toEqual(['Outbox API', 'Outbox retry API', 'Outbox delete API']);
    });
  });

  describe('error messages', () => {
    it('uses the envelope error text and the HTTP status code', async () => {
      stub(Response.json({ error: 'No such entry' }, { status: 404 }));
      await expect(retryOutboxEntry('x')).rejects.toMatchObject({
        message: 'No such entry',
        statusCode: 404,
      });
      stub(Response.json({ error: 'Locked' }, { status: 409 }));
      await expect(deleteOutboxEntry('x')).rejects.toMatchObject({
        message: 'Locked',
        statusCode: 409,
      });
      stub(Response.json({ error: 'Down' }, { status: 503 }));
      await expect(getOutboxEntries()).rejects.toThrow(new Error('Down'));
    });

    it.each([
      ['a blank string', { error: '   ' }],
      ['a non-string', { error: 7 }],
      ['a missing field', {}],
      ['a null body', null],
    ])('falls back to an empty message for %s', async (_label, body) => {
      stub(Response.json(body, { status: 500 }));
      await expect(getOutboxEntries()).rejects.toMatchObject({ message: '' });
      stub(Response.json(body, { status: 500 }));
      await expect(retryOutboxEntry('x')).rejects.toMatchObject({ message: '', statusCode: 500 });
      stub(Response.json(body, { status: 500 }));
      await expect(deleteOutboxEntry('x')).rejects.toMatchObject({ message: '', statusCode: 500 });
    });

    it('keeps the status when the error body is not JSON', async () => {
      stub(
        new Response('<html>oops</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
      );
      await expect(retryOutboxEntry('x')).rejects.toMatchObject({ message: '', statusCode: 502 });
      stub(new Response('oops', { status: 500 }));
      await expect(getOutboxEntries()).rejects.toMatchObject({ message: '' });
    });

    it('does not add a status code to list errors', async () => {
      stub(Response.json({ error: 'x' }, { status: 500 }));
      const error = await getOutboxEntries().catch((caught: unknown) => caught);
      expect((error as { statusCode?: number }).statusCode).toBeUndefined();
    });
  });
});
