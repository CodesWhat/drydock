import {
  getWatcherEditor,
  saveWatcherEdits,
  WatcherEditorHttpError,
} from '@/services/config-editor';

const request = { revision: 'r1', changes: [] };
const valid = {
  saved: true,
  applied: true,
  changedKeys: [],
  restartRequired: [],
  errors: [],
};

function stub(response: Response) {
  const fetch = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('config-editor mutants', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the exact PATCH request', async () => {
    const fetch = stub(Response.json(valid));
    await saveWatcherEdits(request);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/api/v1/config/editor/watchers');
    expect(init.method).toBe('PATCH');
    expect(init.credentials).toBe('include');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init.body).toBe(JSON.stringify(request));
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends the exact GET request with a timeout signal', async () => {
    const fetch = stub(Response.json({ available: true, watchers: [] }));
    await getWatcherEditor();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/api/v1/config/editor/watchers');
    expect(init.credentials).toBe('include');
    expect(init.method).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('names the status in the HTTP error message', async () => {
    stub(Response.json({ error: 'x' }, { status: 503 }));
    const error = await getWatcherEditor().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WatcherEditorHttpError);
    expect((error as Error).message).toBe('Watcher editor HTTP 503');
    expect((error as WatcherEditorHttpError).status).toBe(503);
    expect((error as WatcherEditorHttpError).reason).toBeUndefined();
  });

  it('names the status in the write error message when the body is not JSON', async () => {
    stub(new Response('<html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    const error = await saveWatcherEdits(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WatcherEditorHttpError);
    expect((error as Error).message).toBe('Watcher editor HTTP 502');
    expect((error as WatcherEditorHttpError).reason).toBeUndefined();
  });

  it('names the editor in invalid-JSON errors on read and write', async () => {
    stub(new Response('nope', { headers: { 'content-type': 'application/json' } }));
    await expect(getWatcherEditor()).rejects.toThrow('Watcher editor returned invalid JSON.');
    stub(new Response('nope', { headers: { 'content-type': 'application/json' } }));
    await expect(saveWatcherEdits(request)).rejects.toThrow(
      'Watcher editor returned invalid JSON.',
    );
  });

  it('names the editor in non-JSON content-type errors', async () => {
    stub(new Response('x', { headers: { 'content-type': 'text/plain' } }));
    await expect(getWatcherEditor()).rejects.toThrow('Watcher editor');
  });

  it('rejects each missing or mistyped required field on its own', async () => {
    const cases: Array<Record<string, unknown>> = [
      { ...valid, saved: undefined },
      { ...valid, saved: 'true' },
      { ...valid, applied: undefined },
      { ...valid, applied: 1 },
      { ...valid, errors: undefined },
      { ...valid, errors: {} },
      { ...valid, restartRequired: undefined },
      { ...valid, restartRequired: 'none' },
      { ...valid, reload: { applied: true } },
      { ...valid, reload: { applied: 'yes', errors: [] } },
      { ...valid, reload: { applied: true, errors: 'x' } },
      { ...valid, reload: null },
    ];
    for (const body of cases) {
      stub(Response.json(body, { status: 200 }));
      const error = await saveWatcherEdits(request).catch((caught: unknown) => caught);
      expect(error, JSON.stringify(body)).toBeInstanceOf(WatcherEditorHttpError);
      expect((error as WatcherEditorHttpError).status).toBe(200);
    }
  });

  it('rejects a null body and keeps the refusal reason from a bad envelope', async () => {
    stub(Response.json(null, { status: 200 }));
    await expect(saveWatcherEdits(request)).rejects.toBeInstanceOf(WatcherEditorHttpError);

    stub(Response.json({ details: { reason: 'recovery-assurance' } }, { status: 403 }));
    await expect(saveWatcherEdits(request)).rejects.toMatchObject({
      status: 403,
      reason: 'recovery-assurance',
    });
  });

  it('accepts a body with a valid reload block and with none', async () => {
    stub(Response.json({ ...valid, reload: { applied: false, errors: [] } }));
    await expect(saveWatcherEdits(request)).resolves.toMatchObject({ status: 200, saved: true });
    stub(Response.json(valid, { status: 409 }));
    await expect(saveWatcherEdits(request)).resolves.toEqual({ ...valid, status: 409 });
  });

  it('lets the status override anything the body claims', async () => {
    stub(Response.json({ ...valid, status: 999 }, { status: 200 }));
    await expect(saveWatcherEdits(request)).resolves.toMatchObject({ status: 200 });
  });
});
