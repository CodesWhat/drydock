import { ActionEditorHttpError, getActionEditor, saveActionEdits } from '@/services/action-editor';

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

describe('action-editor mutants', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the exact PATCH request', async () => {
    const fetch = stub(Response.json(valid));
    await saveActionEdits(request);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/api/v1/config/editor/actions');
    expect(init.method).toBe('PATCH');
    expect(init.credentials).toBe('include');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init.body).toBe(JSON.stringify(request));
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends the exact GET request with a timeout signal', async () => {
    const fetch = stub(Response.json({ available: true, actions: [] }));
    await getActionEditor();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/api/v1/config/editor/actions');
    expect(init.credentials).toBe('include');
    expect(init.method).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('names the status in the HTTP error message', async () => {
    stub(Response.json({ error: 'x' }, { status: 503 }));
    const error = await getActionEditor().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionEditorHttpError);
    expect((error as Error).message).toBe('Action editor HTTP 503');
    expect((error as ActionEditorHttpError).status).toBe(503);
    expect((error as ActionEditorHttpError).reason).toBeUndefined();
  });

  it('names the status in the write error message when the body is not JSON', async () => {
    stub(new Response('<html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    const error = await saveActionEdits(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionEditorHttpError);
    expect((error as Error).message).toBe('Action editor HTTP 502');
    expect((error as ActionEditorHttpError).reason).toBeUndefined();
  });

  it('names the editor in invalid-JSON errors on read and write', async () => {
    stub(new Response('nope', { headers: { 'content-type': 'application/json' } }));
    await expect(getActionEditor()).rejects.toThrow('Action editor returned invalid JSON.');
    stub(new Response('nope', { headers: { 'content-type': 'application/json' } }));
    await expect(saveActionEdits(request)).rejects.toThrow('Action editor returned invalid JSON.');
  });

  it('names the editor in non-JSON content-type errors', async () => {
    stub(new Response('x', { headers: { 'content-type': 'text/plain' } }));
    await expect(getActionEditor()).rejects.toThrow('Action editor');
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
      { ...valid, changedKeys: undefined },
      { ...valid, changedKeys: 'none' },
      { ...valid, reload: { applied: true } },
      { ...valid, reload: { applied: 'yes', errors: [] } },
      { ...valid, reload: { applied: true, errors: 'x' } },
      { ...valid, reload: null },
    ];
    for (const body of cases) {
      stub(Response.json(body, { status: 200 }));
      const error = await saveActionEdits(request).catch((caught: unknown) => caught);
      expect(error, JSON.stringify(body)).toBeInstanceOf(ActionEditorHttpError);
      expect((error as ActionEditorHttpError).status).toBe(200);
    }
  });

  it('rejects a null body and keeps the refusal reason from a bad envelope', async () => {
    stub(Response.json(null, { status: 200 }));
    await expect(saveActionEdits(request)).rejects.toBeInstanceOf(ActionEditorHttpError);

    stub(Response.json({ details: { reason: 'recovery-assurance' } }, { status: 403 }));
    await expect(saveActionEdits(request)).rejects.toMatchObject({
      status: 403,
      reason: 'recovery-assurance',
    });
  });

  it('accepts a body with a valid reload block and with none', async () => {
    stub(Response.json({ ...valid, reload: { applied: false, errors: [] } }));
    await expect(saveActionEdits(request)).resolves.toMatchObject({ status: 200, saved: true });
    stub(Response.json(valid, { status: 409 }));
    await expect(saveActionEdits(request)).resolves.toEqual({ ...valid, status: 409 });
  });

  it('lets the status override anything the body claims', async () => {
    stub(Response.json({ ...valid, status: 999 }, { status: 200 }));
    await expect(saveActionEdits(request)).resolves.toMatchObject({ status: 200 });
  });
});
