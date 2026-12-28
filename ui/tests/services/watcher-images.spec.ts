import {
  getWatcherImages,
  saveWatcherImages,
  WatcherImagesHttpError,
} from '@/services/watcher-images';

const revision = 'r'.repeat(43);

describe('watcher image list service', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the snapshot of one watcher, encoding its name', async () => {
    const body = {
      watcher: 'my list',
      path: '/config/images.yml',
      available: true,
      revision,
      writable: true,
      entries: [{ name: 'web', image: 'nginx:1', labels: {}, raw: 'nginx:1' }],
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', fetch);
    await expect(getWatcherImages('my list')).resolves.toEqual(body);
    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/config/editor/watchers/my%20list/images',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, 'recovery-assurance'],
    [404, undefined],
    [429, undefined],
  ])('reports snapshot HTTP%s with the server reason', async (status, reason) => {
    const body = reason ? { details: { reason } } : { error: 'No' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status })));
    const failure = await getWatcherImages('files').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WatcherImagesHttpError);
    expect(failure).toMatchObject({ status, reason });
  });

  it('reports a failed snapshot whose body is not JSON without a reason', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: 500 })));
    await expect(getWatcherImages('files')).rejects.toMatchObject({
      status: 500,
      reason: undefined,
    });
  });

  it('sends the revision and changes in one PATCH and returns the outcome with its status', async () => {
    const request = {
      revision,
      changes: [{ operation: 'add' as const, entry: { image: 'nginx:2' } }],
    };
    const body = {
      saved: true,
      applied: true,
      revision: 'n'.repeat(43),
      added: ['nginx:2'],
      changed: [],
      removed: [],
      entries: [],
      errors: [],
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', fetch);
    await expect(saveWatcherImages('files', request)).resolves.toEqual({ status: 200, ...body });
    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/config/editor/watchers/files/images',
      expect.objectContaining({
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([400, 409, 500])('keeps the HTTP%s refusal body as an outcome', async (status) => {
    const body = {
      saved: false,
      applied: false,
      added: [],
      changed: [],
      removed: [],
      readOnlyReason: 'file-not-writable',
      errors: [{ change: 0, entry: 2, message: 'image is required' }],
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status })));
    await expect(saveWatcherImages('files', { revision, changes: [] })).resolves.toEqual({
      status,
      ...body,
    });
  });

  it.each([
    null,
    {},
    { saved: true },
    { saved: true, applied: true },
    { saved: true, applied: true, errors: 'invalid' },
  ])('rejects incomplete write envelopes %j', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 200 })));
    await expect(saveWatcherImages('files', { revision, changes: [] })).rejects.toBeInstanceOf(
      WatcherImagesHttpError,
    );
  });

  it('carries the server reason on a refused write that is not an outcome', async () => {
    const body = { error: 'Forbidden', details: { reason: 'recovery-assurance' } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 403 })));
    await expect(saveWatcherImages('files', { revision, changes: [] })).rejects.toMatchObject({
      status: 403,
      reason: 'recovery-assurance',
    });
  });

  it('throws an HTTP error when a failed write has no readable body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 502 })));
    await expect(saveWatcherImages('files', { revision, changes: [] })).rejects.toMatchObject({
      status: 502,
    });
  });

  it('surfaces a successful response that is not JSON as the parse error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 200 })));
    await expect(saveWatcherImages('files', { revision, changes: [] })).rejects.not.toBeInstanceOf(
      WatcherImagesHttpError,
    );
  });
});
