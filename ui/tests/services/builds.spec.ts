import {
  BuildApiError,
  buildLogFileUrl,
  buildLogStreamUrl,
  cancelBuild,
  createBuild,
  deleteBuild,
  getBuild,
  getBuildCapabilities,
  getBuildLog,
  listAllBuilds,
  pushBuild,
  rebuildBuild,
  recreateBuildContainers,
  tagBuild,
} from '@/services/builds';

const fetchMock = vi.fn();

function reply(body: unknown, status = 200) {
  return {
    ok: status < 400,
    status,
    statusText: 'x',
    json: () => (body === undefined ? Promise.reject(new Error('no body')) : Promise.resolve(body)),
    text: () => Promise.resolve(body === undefined ? 'nope' : JSON.stringify(body)),
    headers: { get: () => 'application/json' },
  };
}

describe('builds service', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('reads capabilities', async () => {
    fetchMock.mockResolvedValue(reply({ enabled: true, hosts: [], registries: [] }));
    await expect(getBuildCapabilities()).resolves.toMatchObject({ enabled: true });
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/builds/capabilities', expect.anything());
  });

  it('loads every page of builds', async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ data: [{ id: 'a' }], total: 2, hasMore: true }))
      .mockResolvedValueOnce(reply({ data: [{ id: 'b' }], total: 2, hasMore: false }));
    await expect(listAllBuilds()).resolves.toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/builds?limit=200&offset=1');
  });

  it('stops paging on an empty page', async () => {
    fetchMock.mockResolvedValue(reply({ data: [], total: 5, hasMore: true }));
    await expect(listAllBuilds()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('unwraps data for one build and its log', async () => {
    fetchMock.mockResolvedValueOnce(reply({ data: { id: 'a b' } }));
    await expect(getBuild('a b')).resolves.toEqual({ id: 'a b' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/builds/a%20b');
    fetchMock.mockResolvedValueOnce(reply({ data: [], truncated: true }));
    await expect(getBuildLog('a')).resolves.toEqual({ data: [], truncated: true });
  });

  it.each([
    [
      'create',
      () => createBuild({ hostId: 'h', tag: 't:1', source: { type: 'git', url: 'u' } }),
      '',
    ],
    ['cancel', () => cancelBuild('a'), '/a/cancel'],
    ['push', () => pushBuild('a', { registryId: 'r', repository: 'x', tag: '1' }), '/a/push'],
    ['tag', () => tagBuild('a', 'sha256:1'), '/a/tag'],
    [
      'recreate',
      () => recreateBuildContainers('a', { imageId: 'sha256:1', containers: ['c1'] }),
      '/a/recreate',
    ],
    ['rebuild', () => rebuildBuild('a', {}), '/a/rebuild'],
  ])('posts %s', async (_name, call, path) => {
    fetchMock.mockResolvedValue(reply({ data: { id: 'n' } }, 202));
    await expect(call()).resolves.toEqual({ id: 'n' });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/v1/builds${path}`,
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );
  });

  it('deletes a record', async () => {
    fetchMock.mockResolvedValue(reply(undefined, 204));
    await expect(deleteBuild('a')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE' });
  });

  it('carries the server message, code and details', async () => {
    fetchMock.mockResolvedValue(
      reply({ error: 'taken', code: 'image-tag-exists', details: { imageId: 'x' } }, 409),
    );
    const failure = await createBuild({
      hostId: 'h',
      tag: 't:1',
      source: { type: 'git', url: 'u' },
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BuildApiError);
    expect(failure).toMatchObject({
      message: 'taken',
      status: 409,
      code: 'image-tag-exists',
      details: { imageId: 'x' },
    });
  });

  it('falls back to the status when the error body is unreadable', async () => {
    fetchMock.mockResolvedValueOnce(reply(undefined, 500));
    await expect(getBuild('a')).rejects.toMatchObject({ message: 'HTTP 500', code: '' });
    fetchMock.mockResolvedValueOnce(reply(null, 502));
    await expect(deleteBuild('a')).rejects.toMatchObject({ message: 'HTTP 502', details: {} });
  });

  it('builds log URLs', () => {
    expect(buildLogFileUrl('a b')).toBe('/api/v1/builds/a%20b/log.txt');
    expect(buildLogStreamUrl('a', 7)).toBe('/api/v1/builds/a/log/stream?cursor=7');
  });
});
