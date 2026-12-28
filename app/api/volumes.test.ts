import { PassThrough, Readable, Writable } from 'node:stream';
import { VolumeBrowserError } from '../volumes/errors.js';
import { getRouteScope } from './route-scopes.js';

const { mockRouter } = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn(), put: vi.fn() },
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));
vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));
vi.mock('express-rate-limit', () => ({
  default: vi.fn((options: unknown) => ({ rateLimiter: options })),
}));
vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

const mockGetServerConfiguration = vi.hoisted(() => vi.fn(() => ({}) as Record<string, unknown>));
vi.mock('../configuration/index.js', () => ({
  getServerConfiguration: () => mockGetServerConfiguration(),
}));

const mockRecordAuditEvent = vi.hoisted(() => vi.fn());
vi.mock('./audit-events.js', () => ({
  recordAuditEvent: (...args: unknown[]) => mockRecordAuditEvent(...args),
}));

const mockGetWatchers = vi.hoisted(() => vi.fn());
vi.mock('../registry/index.js', () => ({
  getState: () => ({ watcher: mockGetWatchers() }),
}));

const mockListVolumeFiles = vi.hoisted(() => vi.fn());
const mockOpenVolumeDownload = vi.hoisted(() => vi.fn());
const mockGetMaxDownloadBytes = vi.hoisted(() => vi.fn(() => 1024));
const mockUploadVolumeFile = vi.hoisted(() => vi.fn());
const mockGetMaxUploadBytes = vi.hoisted(() => vi.fn(() => 1024));
vi.mock('../volumes/browser.js', () => ({
  listVolumeFiles: (...args: unknown[]) => mockListVolumeFiles(...args),
  openVolumeDownload: (...args: unknown[]) => mockOpenVolumeDownload(...args),
  uploadVolumeFile: (...args: unknown[]) => mockUploadVolumeFile(...args),
  getMaxDownloadBytes: () => mockGetMaxDownloadBytes(),
  getMaxUploadBytes: () => mockGetMaxUploadBytes(),
}));

const mockAssertControllerOnDaemon = vi.hoisted(() => vi.fn());
vi.mock('../volumes/helper.js', () => ({
  assertControllerOnDaemon: (...args: unknown[]) => mockAssertControllerOnDaemon(...args),
}));

import * as volumesRouter from './volumes.js';

const localDockerApi = { tag: 'local-docker-api' };

function watcher(name: string, overrides: Record<string, unknown> = {}) {
  return { type: 'docker', name, dockerApi: localDockerApi, ...overrides };
}

type Handler = (req: unknown, res: unknown) => Promise<void>;

function handlerFor(path: string): Handler {
  volumesRouter.init();
  return mockRouter.get.mock.calls.find((call) => call[0] === path)?.at(-1);
}

function uploadHandler(): Handler {
  volumesRouter.init();
  return mockRouter.put.mock.calls.find((call) => call[0] === '/:name/files')?.at(-1);
}

function createResponse() {
  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      (res as unknown as { headersSent: boolean }).headersSent = true;
      callback();
    },
  }) as Writable & Record<string, any>;
  res.headersSent = false;
  res.statusCode = 200;
  res.body = undefined;
  res.status = vi.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn((payload: unknown) => {
    res.body = payload;
    res.headersSent = true;
    return res;
  });
  res.setHeader = vi.fn((name: string, value: string) => {
    headers[name] = value;
  });
  res.removeHeader = vi.fn((name: string) => {
    delete headers[name];
  });
  const destroy = res.destroy.bind(res);
  res.destroy = vi.fn((error?: Error) => destroy(error));
  return Object.assign(res, {
    headers,
    text: () => Buffer.concat(chunks).toString(),
  }) as unknown as Writable & {
    headers: Record<string, string>;
    text: () => string;
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
    removeHeader: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    statusCode: number;
    body: any;
    headersSent: boolean;
  };
}

const adminRequest = (extra: Record<string, unknown> = {}) => ({
  principal: { kind: 'session', username: 'admin', role: 'admin' },
  params: { name: 'data' },
  query: {},
  ...extra,
});

function createLease(overrides: Record<string, unknown> = {}) {
  const controller = new AbortController();
  return {
    release: vi.fn().mockResolvedValue(undefined),
    signal: controller.signal,
    abort: (reason: unknown) => controller.abort(reason),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetWatchers.mockReturnValue({ 'docker.local': watcher('local') });
  mockGetMaxDownloadBytes.mockReturnValue(1024);
  mockGetMaxUploadBytes.mockReturnValue(1024);
  mockAssertControllerOnDaemon.mockResolvedValue(undefined);
});

describe('init', () => {
  test('registers the upload route behind a stricter rate limit and the admin scope', () => {
    volumesRouter.init();

    const upload = mockRouter.put.mock.calls.find((call) => call[0] === '/:name/files');
    expect(upload?.[1]).toStrictEqual({
      rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 10 }),
    });
    expect(getRouteScope(upload?.at(-1))).toBe('admin');
  });

  test('registers nocache and both routes behind a rate limit and the admin scope', () => {
    const router = volumesRouter.init();

    expect(router.use).toHaveBeenCalledWith('nocache-middleware');
    const files = mockRouter.get.mock.calls.find((call) => call[0] === '/:name/files');
    const download = mockRouter.get.mock.calls.find((call) => call[0] === '/:name/download');
    expect(files?.[1]).toStrictEqual({
      rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 60 }),
    });
    expect(download?.[1]).toStrictEqual({
      rateLimiter: expect.objectContaining({ windowMs: 60_000, max: 10 }),
    });
    expect(getRouteScope(files?.at(-1))).toBe('admin');
    expect(getRouteScope(download?.at(-1))).toBe('admin');
  });

  test('keys the limits by identity when identity keying is on', () => {
    mockGetServerConfiguration.mockReturnValueOnce({ ratelimit: { identitykeying: true } });

    volumesRouter.init();

    const files = mockRouter.get.mock.calls.find((call) => call[0] === '/:name/files');
    expect(files?.[1].rateLimiter.keyGenerator).toEqual(expect.any(Function));
  });
});

describe('authorization', () => {
  test.each([
    ['a viewer', { kind: 'session', username: 'v', role: 'viewer' }],
    ['an operator', { kind: 'session', username: 'o', role: 'operator' }],
    [
      'a key without the admin scope',
      {
        kind: 'api-key',
        username: 'k',
        keyId: 'k1',
        scopes: ['read', 'containers:update'],
        parentKeyId: null,
      },
    ],
  ])('%s is refused on both routes before anything runs', async (_label, principal) => {
    for (const path of ['/:name/files', '/:name/download']) {
      const res = createResponse();

      await handlerFor(path)({ ...adminRequest(), principal }, res);

      expect(res.statusCode).toBe(403);
    }
    expect(mockListVolumeFiles).not.toHaveBeenCalled();
    expect(mockOpenVolumeDownload).not.toHaveBeenCalled();
    // The refusal itself may audit as auth-denied; no volume action is recorded.
    expect(mockRecordAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: expect.stringMatching(/^volume-/) }),
    );
  });

  test('an admin key and an admin session get through', async () => {
    mockListVolumeFiles.mockResolvedValue({
      path: '/',
      entries: [],
      truncated: false,
      inUse: false,
    });
    const key = {
      kind: 'api-key',
      username: 'k',
      keyId: 'k1',
      scopes: ['admin'],
      parentKeyId: null,
    };

    for (const principal of [key, adminRequest().principal]) {
      const res = createResponse();
      await handlerFor('/:name/files')({ ...adminRequest(), principal }, res);
      expect(res.statusCode).toBe(200);
    }
  });
});

describe('GET /:name/files', () => {
  const listing = {
    path: '/sub',
    entries: [{ name: 'a.txt', type: 'file', size: 3, mtime: null, mode: 420 }],
    truncated: false,
    inUse: true,
  };

  test('lists a directory through the only local watcher', async () => {
    mockListVolumeFiles.mockResolvedValue(listing);
    const res = createResponse();

    await handlerFor('/:name/files')(adminRequest({ query: { path: '/sub' } }), res);

    expect(mockListVolumeFiles).toHaveBeenCalledWith(
      localDockerApi,
      'data',
      expect.objectContaining({ relative: '/sub', absolute: '/v/sub' }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toStrictEqual({ volume: 'data', watcher: 'local', ...listing });
  });

  test('lists the volume root when no path is given', async () => {
    mockListVolumeFiles.mockResolvedValue({ ...listing, path: '/' });
    const res = createResponse();

    await handlerFor('/:name/files')(adminRequest(), res);

    expect(mockListVolumeFiles.mock.calls[0]?.[2]).toMatchObject({ relative: '/' });
  });

  test('records the volume and path in the audit log, never the contents', async () => {
    mockListVolumeFiles.mockResolvedValue(listing);

    await handlerFor('/:name/files')(adminRequest({ query: { path: '/sub' } }), createResponse());

    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'volume-browse',
      containerName: 'data',
      status: 'success',
      details: 'Listed "/sub" on watcher local',
    });
    expect(JSON.stringify(mockRecordAuditEvent.mock.calls)).not.toContain('a.txt');
  });

  test('writes no audit entry when the listing fails', async () => {
    mockListVolumeFiles.mockRejectedValue(new VolumeBrowserError(404, 'gone', 'volume-not-found'));

    await handlerFor('/:name/files')(adminRequest(), createResponse());

    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('fails with a 500 and sends no listing when the audit write throws', async () => {
    mockListVolumeFiles.mockResolvedValue(listing);
    mockRecordAuditEvent.mockImplementationOnce(() => {
      throw new Error('audit store unavailable');
    });
    const res = createResponse();

    await handlerFor('/:name/files')(adminRequest(), res);

    expect(res.statusCode).toBe(500);
    expect(res.body).toStrictEqual({
      error: 'Volume browser request failed',
      code: 'internal-error',
    });
  });

  test('maps a volume browser error to its status and reason', async () => {
    mockListVolumeFiles.mockRejectedValue(
      new VolumeBrowserError(501, 'not in a container', 'not-containerized'),
    );
    const res = createResponse();

    await handlerFor('/:name/files')(adminRequest(), res);

    expect(res.statusCode).toBe(501);
    expect(res.body).toStrictEqual({
      error: 'not in a container',
      code: 'not-implemented',
      details: { reason: 'not-containerized' },
    });
  });

  test('answers 500 without leaking an unexpected error', async () => {
    mockListVolumeFiles.mockRejectedValue(new Error('connect ECONNREFUSED /var/run/docker.sock'));
    const res = createResponse();

    await handlerFor('/:name/files')(adminRequest(), res);

    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('docker.sock');
  });

  test.each([
    ['a traversal', { path: '/a/../../etc' }],
    ['an encoded traversal', { path: '%2e%2e/etc' }],
    ['a NUL byte', { path: '/a\0b' }],
    ['a repeated path', { path: ['/a', '/b'] }],
  ])('rejects %s with a 400 before touching Docker', async (_label, query) => {
    const res = createResponse();

    await handlerFor('/:name/files')(adminRequest({ query }), res);

    expect(res.statusCode).toBe(400);
    expect(res.body.details).toStrictEqual({ reason: 'invalid-path' });
    expect(mockListVolumeFiles).not.toHaveBeenCalled();
  });

  test.each(['', '..', 'a/b', '-lead', '.hidden', 'x'.repeat(256), 'bad name'])(
    'rejects the volume name %j',
    async (name) => {
      const res = createResponse();

      await handlerFor('/:name/files')(adminRequest({ params: { name } }), res);

      expect(res.statusCode).toBe(400);
      expect(res.body.details).toStrictEqual({ reason: 'invalid-volume-name' });
      expect(mockListVolumeFiles).not.toHaveBeenCalled();
    },
  );

  describe('watcher selection', () => {
    test('requires ?watcher= when there are several local watchers', async () => {
      mockGetWatchers.mockReturnValue({
        'docker.local': watcher('local'),
        'docker.edge': watcher('edge'),
      });
      const res = createResponse();

      await handlerFor('/:name/files')(adminRequest(), res);

      expect(res.statusCode).toBe(400);
      expect(res.body.details).toStrictEqual({
        reason: 'watcher-required',
      });
      expect(res.body.error).toContain('edge');
      expect(res.body.error).toContain('local');
    });

    test.each(['edge', 'docker.edge'])(
      'selects a local watcher by name or id (%s)',
      async (requested) => {
        const edgeApi = { tag: 'edge-docker-api' };
        mockGetWatchers.mockReturnValue({
          'docker.local': watcher('local'),
          'docker.edge': watcher('edge', { dockerApi: edgeApi }),
        });
        mockListVolumeFiles.mockResolvedValue({
          path: '/',
          entries: [],
          truncated: false,
          inUse: null,
        });
        const res = createResponse();

        await handlerFor('/:name/files')(adminRequest({ query: { watcher: requested } }), res);

        expect(mockListVolumeFiles.mock.calls[0]?.[0]).toBe(edgeApi);
        expect(res.body.watcher).toBe('edge');
      },
    );

    test('answers 501 for an agent-hosted watcher named explicitly', async () => {
      mockGetWatchers.mockReturnValue({
        'docker.local': watcher('local'),
        'edge1.docker.remote': watcher('remote', { agent: 'edge1' }),
      });

      for (const requested of ['remote', 'edge1.docker.remote']) {
        const res = createResponse();
        await handlerFor('/:name/files')(adminRequest({ query: { watcher: requested } }), res);
        expect(res.statusCode).toBe(501);
        expect(res.body.details).toStrictEqual({ reason: 'agent-watcher-unsupported' });
      }
      expect(mockListVolumeFiles).not.toHaveBeenCalled();
    });

    test('prefers the local watcher when an agent watcher shares its name', async () => {
      mockGetWatchers.mockReturnValue({
        'docker.local': watcher('local'),
        'edge1.docker.local': watcher('local', { agent: 'edge1', dockerApi: { tag: 'agent' } }),
      });
      mockListVolumeFiles.mockResolvedValue({
        path: '/',
        entries: [],
        truncated: false,
        inUse: false,
      });

      await handlerFor('/:name/files')(
        adminRequest({ query: { watcher: 'local' } }),
        createResponse(),
      );

      expect(mockListVolumeFiles.mock.calls[0]?.[0]).toBe(localDockerApi);
    });

    test('answers 501 when every Docker watcher is agent-hosted', async () => {
      mockGetWatchers.mockReturnValue({
        'edge1.docker.remote': watcher('remote', { agent: 'edge1' }),
      });
      const res = createResponse();

      await handlerFor('/:name/files')(adminRequest(), res);

      expect(res.statusCode).toBe(501);
      expect(res.body.details).toStrictEqual({ reason: 'agent-watcher-unsupported' });
    });

    test('answers 404 for an unknown watcher and when there is no Docker watcher', async () => {
      const unknown = createResponse();
      await handlerFor('/:name/files')(adminRequest({ query: { watcher: 'nope' } }), unknown);
      expect(unknown.statusCode).toBe(404);

      mockGetWatchers.mockReturnValue({ 'file.config': { type: 'file', name: 'config' } });
      const none = createResponse();
      await handlerFor('/:name/files')(adminRequest(), none);
      expect(none.statusCode).toBe(404);
      expect(none.body.details).toStrictEqual({ reason: 'watcher-not-found' });
    });

    describe('a watcher connected over TCP or SSH', () => {
      const remoteApi = { tag: 'remote-docker-api' };
      const remoteWatchers = () => ({
        'docker.proxied': watcher('proxied', {
          dockerApi: remoteApi,
          configuration: { host: 'socket-proxy', port: 2375 },
        }),
      });

      test('is browsed once the daemon proves it holds this controller', async () => {
        mockGetWatchers.mockReturnValue(remoteWatchers());
        mockListVolumeFiles.mockResolvedValue({
          path: '/',
          entries: [],
          truncated: false,
          inUse: false,
        });
        const res = createResponse();

        await handlerFor('/:name/files')(adminRequest(), res);

        expect(mockAssertControllerOnDaemon).toHaveBeenCalledWith(remoteApi);
        expect(mockListVolumeFiles.mock.calls[0]?.[0]).toBe(remoteApi);
        expect(res.statusCode).toBe(200);
      });

      test('is refused with the unavailable answer when the daemon is not this controller own', async () => {
        mockGetWatchers.mockReturnValue(remoteWatchers());
        mockAssertControllerOnDaemon.mockRejectedValue(
          new VolumeBrowserError(501, 'not here', 'not-containerized'),
        );

        for (const handler of [handlerFor('/:name/files'), handlerFor('/:name/download')]) {
          const res = createResponse();
          await handler(adminRequest(), res);
          expect(res.statusCode).toBe(501);
          expect(res.body.details).toStrictEqual({ reason: 'not-containerized' });
        }
        const upload = createResponse();
        await uploadHandler()(
          adminRequest({
            query: { path: '/a.txt' },
            headers: { 'content-type': 'application/octet-stream', 'content-length': '3' },
          }),
          upload,
        );
        expect(upload.statusCode).toBe(501);
        expect(mockListVolumeFiles).not.toHaveBeenCalled();
        expect(mockOpenVolumeDownload).not.toHaveBeenCalled();
        expect(mockUploadVolumeFile).not.toHaveBeenCalled();
      });

      test('is not asked to prove anything when it reads the local socket', async () => {
        mockListVolumeFiles.mockResolvedValue({
          path: '/',
          entries: [],
          truncated: false,
          inUse: false,
        });

        await handlerFor('/:name/files')(adminRequest(), createResponse());

        expect(mockAssertControllerOnDaemon).not.toHaveBeenCalled();
      });
    });

    test('answers 501 for a watcher that has no Docker client yet', async () => {
      mockGetWatchers.mockReturnValue({
        'docker.local': { type: 'docker', name: 'local' },
      });
      const res = createResponse();

      await handlerFor('/:name/files')(adminRequest(), res);

      expect(res.statusCode).toBe(501);
      expect(res.body.details).toStrictEqual({ reason: 'watcher-not-ready' });
    });

    test('rejects a repeated watcher parameter', async () => {
      const res = createResponse();

      await handlerFor('/:name/files')(adminRequest({ query: { watcher: ['a', 'b'] } }), res);

      expect(res.statusCode).toBe(400);
      expect(res.body.details).toStrictEqual({ reason: 'invalid-query' });
    });
  });
});

describe('GET /:name/download', () => {
  function download(overrides: Record<string, unknown> = {}) {
    const lease = createLease();
    return {
      lease,
      stream: Readable.from([Buffer.from('tar-'), Buffer.from('bytes')]),
      transforms: [],
      filename: 'data-sub.tar',
      contentType: 'application/x-tar',
      ...overrides,
    };
  }

  test('streams the archive with safe headers and releases the helper', async () => {
    const opened = download();
    mockOpenVolumeDownload.mockResolvedValue(opened);
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest({ query: { path: '/sub' } }), res);

    expect(mockOpenVolumeDownload).toHaveBeenCalledWith(
      localDockerApi,
      'data',
      expect.objectContaining({ relative: '/sub' }),
      { raw: false, maxBytes: 1024 },
    );
    expect(res.statusCode).toBe(200);
    expect(res.text()).toBe('tar-bytes');
    expect(res.headers).toMatchObject({
      'Content-Type': 'application/x-tar',
      'Content-Disposition': 'attachment; filename="data-sub.tar"; filename*=UTF-8\'\'data-sub.tar',
      'X-Content-Type-Options': 'nosniff',
    });
    expect(res.headers['Content-Length']).toBeUndefined();
    expect(opened.lease.release).toHaveBeenCalledTimes(1);
  });

  test('records the volume and path in the audit log', async () => {
    mockOpenVolumeDownload.mockResolvedValue(download());

    await handlerFor('/:name/download')(
      adminRequest({ query: { path: '/sub' } }),
      createResponse(),
    );

    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'volume-download',
      containerName: 'data',
      status: 'info',
      details: 'Downloading "/sub" as tar from watcher local',
    });
  });

  test('serves one file raw with its length and passes the format on', async () => {
    mockOpenVolumeDownload.mockResolvedValue(
      download({
        stream: Readable.from([Buffer.from('hello')]),
        filename: 'notes.txt',
        contentType: 'application/octet-stream',
        contentLength: 5,
      }),
    );
    const res = createResponse();

    await handlerFor('/:name/download')(
      adminRequest({ query: { path: '/notes.txt', format: 'raw' } }),
      res,
    );

    expect(mockOpenVolumeDownload.mock.calls[0]?.[3]).toStrictEqual({ raw: true, maxBytes: 1024 });
    expect(res.text()).toBe('hello');
    expect(res.headers['Content-Length']).toBe('5');
    expect(res.headers['Content-Type']).toBe('application/octet-stream');
    expect(mockRecordAuditEvent.mock.calls[0]?.[0].details).toBe(
      'Downloading "/notes.txt" as raw from watcher local',
    );
  });

  test('escapes a hostile filename in the header', async () => {
    mockOpenVolumeDownload.mockResolvedValue(
      download({ filename: 'evil"\r\nSet-Cookie: x=1;%\\é☃/\ud800.txt' }),
    );
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest(), res);

    const header = res.headers['Content-Disposition'] as string;
    expect(header).not.toMatch(/[\r\n]/);
    expect(header).toBe(
      'attachment; filename="evil___Set-Cookie: x=1;______.txt"; filename*=UTF-8\'\'evil%22%0D%0ASet-Cookie%3A%20x%3D1%3B%25%5C%C3%A9%E2%98%83%2F%EF%BF%BD.txt',
    );
  });

  test.each(['zip', 'RAW', ''])('rejects the format %j', async (format) => {
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest({ query: { format } }), res);

    expect(res.statusCode).toBe(400);
    expect(res.body.details).toStrictEqual({ reason: 'invalid-query' });
    expect(mockOpenVolumeDownload).not.toHaveBeenCalled();
  });

  test('rejects a repeated format parameter', async () => {
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest({ query: { format: ['raw', 'tar'] } }), res);

    expect(res.statusCode).toBe(400);
  });

  test('rejects a traversal path before opening anything', async () => {
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest({ query: { path: '/../etc' } }), res);

    expect(res.statusCode).toBe(400);
    expect(mockOpenVolumeDownload).not.toHaveBeenCalled();
  });

  test('answers the library error as JSON and writes no audit entry', async () => {
    mockOpenVolumeDownload.mockRejectedValue(new VolumeBrowserError(413, 'too big', 'too-large'));
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest(), res);

    expect(res.statusCode).toBe(413);
    expect(res.body.details).toStrictEqual({ reason: 'too-large' });
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('fails with a 500, releases the helper and drops the stream when the audit write throws', async () => {
    const opened = download();
    mockOpenVolumeDownload.mockResolvedValue(opened);
    mockRecordAuditEvent.mockImplementationOnce(() => {
      throw new Error('audit store unavailable');
    });
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest(), res);

    expect(res.statusCode).toBe(500);
    expect(opened.lease.release).toHaveBeenCalledTimes(1);
    expect(opened.stream.destroyed).toBe(true);
  });

  test('cuts the connection when the stream fails before the first byte', async () => {
    const failing = new Readable({
      read() {
        this.destroy(new VolumeBrowserError(413, 'too big', 'too-large'));
      },
    });
    const opened = download({ stream: failing });
    mockOpenVolumeDownload.mockResolvedValue(opened);
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest(), res);

    expect(res.destroy).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(opened.lease.release).toHaveBeenCalledTimes(1);
  });

  test('cuts the connection when the size cap trips after bytes were sent', async () => {
    let step = 0;
    const failing = new Readable({
      read() {
        step += 1;
        if (step === 1) {
          this.push(Buffer.from('partial'));
          return;
        }
        setImmediate(() => this.destroy(new VolumeBrowserError(413, 'too big', 'too-large')));
      },
    });
    const opened = download({ stream: failing });
    mockOpenVolumeDownload.mockResolvedValue(opened);
    const res = createResponse();

    await handlerFor('/:name/download')(adminRequest(), res);

    expect(res.text()).toBe('partial');
    expect(res.destroy).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(opened.lease.release).toHaveBeenCalledTimes(1);
  });

  test('cuts the connection and releases the helper when the request timeout aborts an idle stream', async () => {
    const lease = createLease();
    const idle = new PassThrough();
    mockOpenVolumeDownload.mockResolvedValue(download({ lease, stream: idle }));
    const res = createResponse();

    const done = handlerFor('/:name/download')(adminRequest(), res);
    await new Promise((resolve) => setImmediate(resolve));
    lease.abort(new VolumeBrowserError(504, 'The volume browser request timed out', 'timeout'));
    await done;

    expect(res.destroy).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(idle.destroyed).toBe(true);
  });

  test('releases the helper when the client goes away mid-download', async () => {
    const lease = createLease();
    const endless = new PassThrough();
    endless.write('some bytes');
    mockOpenVolumeDownload.mockResolvedValue(download({ lease, stream: endless }));
    const res = createResponse();

    const done = handlerFor('/:name/download')(adminRequest(), res);
    await new Promise((resolve) => setImmediate(resolve));
    res.destroy();
    await done;

    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(endless.destroyed).toBe(true);
  });
});

describe('PUT /:name/files', () => {
  function upload(extra: Record<string, unknown> = {}) {
    const { headers: headerOverrides, query: queryOverrides, ...rest } = extra;
    return adminRequest({
      query: { path: '/sub/notes.txt', ...(queryOverrides as object) },
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': '5',
        ...(headerOverrides as object),
      },
      ...rest,
    });
  }

  beforeEach(() => {
    mockUploadVolumeFile.mockResolvedValue({ replaced: false, inUse: true });
  });

  test('streams the request body to the helper and answers 201 for a new file', async () => {
    const req = upload();
    const res = createResponse();

    await uploadHandler()(req, res);

    expect(mockUploadVolumeFile).toHaveBeenCalledWith(
      localDockerApi,
      'data',
      expect.objectContaining({ relative: '/sub/notes.txt', name: 'notes.txt' }),
      req,
      { overwrite: false, size: 5 },
    );
    expect(res.statusCode).toBe(201);
    expect(res.body).toStrictEqual({
      volume: 'data',
      watcher: 'local',
      path: '/sub/notes.txt',
      size: 5,
      overwrite: false,
      replaced: false,
      inUse: true,
    });
    expect(res.setHeader).not.toHaveBeenCalledWith('Connection', 'close');
  });

  test('answers 200 when an existing file was replaced, and passes overwrite on', async () => {
    mockUploadVolumeFile.mockResolvedValue({ replaced: true, inUse: false });
    const res = createResponse();

    await uploadHandler()(upload({ query: { overwrite: 'true' } }), res);

    expect(mockUploadVolumeFile.mock.calls[0]?.[4]).toStrictEqual({ overwrite: true, size: 5 });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ overwrite: true, replaced: true, inUse: false });
  });

  test('passes overwrite=false on, and reports an unknown usage as null', async () => {
    mockUploadVolumeFile.mockResolvedValue({ replaced: false, inUse: null });
    const res = createResponse();

    await uploadHandler()(upload({ query: { overwrite: 'false' } }), res);

    expect(mockUploadVolumeFile.mock.calls[0]?.[4]).toStrictEqual({ overwrite: false, size: 5 });
    expect(res.body.inUse).toBeNull();
  });

  test('audits the volume, path, size, overwrite and whether a file was replaced', async () => {
    mockUploadVolumeFile.mockResolvedValue({ replaced: true, inUse: false });

    await uploadHandler()(upload({ query: { overwrite: 'true' } }), createResponse());

    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'volume-upload',
      containerName: 'data',
      status: 'success',
      details:
        'Uploaded "/sub/notes.txt" (5 bytes) to watcher local, overwrite true, replaced an existing file',
    });

    mockRecordAuditEvent.mockClear();
    mockUploadVolumeFile.mockResolvedValue({ replaced: false, inUse: false });
    await uploadHandler()(upload(), createResponse());

    expect(mockRecordAuditEvent.mock.calls[0]?.[0].details).toBe(
      'Uploaded "/sub/notes.txt" (5 bytes) to watcher local, overwrite false, new file',
    );
  });

  test('writes no audit entry and closes the connection when the upload fails', async () => {
    mockUploadVolumeFile.mockRejectedValue(new VolumeBrowserError(409, 'exists', 'exists'));
    const res = createResponse();

    await uploadHandler()(upload(), res);

    expect(res.statusCode).toBe(409);
    expect(res.body).toStrictEqual({
      error: 'exists',
      code: 'conflict',
      details: { reason: 'exists' },
    });
    expect(res.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('answers 500 without leaking an unexpected error', async () => {
    mockUploadVolumeFile.mockRejectedValue(new Error('connect ECONNREFUSED /var/run/docker.sock'));
    const res = createResponse();

    await uploadHandler()(upload(), res);

    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('docker.sock');
  });

  test('fails with a 500 when the audit write throws', async () => {
    mockRecordAuditEvent.mockImplementationOnce(() => {
      throw new Error('audit store unavailable');
    });
    const res = createResponse();

    await uploadHandler()(upload(), res);

    expect(res.statusCode).toBe(500);
    expect(res.body).toStrictEqual({
      error: 'Volume browser request failed',
      code: 'internal-error',
    });
  });

  describe('authorization', () => {
    test.each([
      ['a viewer', { kind: 'session', username: 'v', role: 'viewer' }],
      ['an operator', { kind: 'session', username: 'o', role: 'operator' }],
      [
        'a key without the admin scope',
        {
          kind: 'api-key',
          username: 'k',
          keyId: 'k1',
          scopes: ['read', 'containers:update'],
          parentKeyId: null,
        },
      ],
    ])('%s is refused before anything runs', async (_label, principal) => {
      const res = createResponse();

      await uploadHandler()({ ...upload(), principal }, res);

      expect(res.statusCode).toBe(403);
      expect(mockUploadVolumeFile).not.toHaveBeenCalled();
      expect(mockRecordAuditEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'volume-upload' }),
      );
    });

    test('an admin key gets through', async () => {
      const principal = {
        kind: 'api-key',
        username: 'k',
        keyId: 'k1',
        scopes: ['admin'],
        parentKeyId: null,
      };
      const res = createResponse();

      await uploadHandler()({ ...upload(), principal }, res);

      expect(res.statusCode).toBe(201);
    });
  });

  describe('size cap', () => {
    test('answers 413 over the cap, before any Docker call, and closes the connection', async () => {
      const res = createResponse();

      await uploadHandler()(upload({ headers: { 'content-length': '1025' } }), res);

      expect(res.statusCode).toBe(413);
      expect(res.body.details).toStrictEqual({ reason: 'too-large' });
      expect(res.body.error).toContain('1024 byte upload limit');
      expect(res.setHeader).toHaveBeenCalledWith('Connection', 'close');
      expect(mockUploadVolumeFile).not.toHaveBeenCalled();
      expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    });

    test('takes a body of exactly the cap, and an empty one', async () => {
      for (const length of ['1024', '0']) {
        const res = createResponse();
        await uploadHandler()(upload({ headers: { 'content-length': length } }), res);
        expect(res.statusCode).toBe(201);
      }
    });

    test('reads the cap from the environment setting', async () => {
      mockGetMaxUploadBytes.mockReturnValue(4);

      const res = createResponse();
      await uploadHandler()(upload(), res);

      expect(res.statusCode).toBe(413);
    });

    test('answers 411 without a Content-Length', async () => {
      const res = createResponse();

      await uploadHandler()(upload({ headers: { 'content-length': undefined } }), res);

      expect(res.statusCode).toBe(411);
      expect(res.body.details).toStrictEqual({ reason: 'length-required' });
      expect(mockUploadVolumeFile).not.toHaveBeenCalled();
    });

    test.each(['abc', '-1', '1e3', '5, 5', '', '1.5', '9'.repeat(16)])(
      'rejects the Content-Length %j',
      async (length) => {
        const res = createResponse();

        await uploadHandler()(upload({ headers: { 'content-length': length } }), res);

        expect(res.statusCode).toBe(400);
        expect(res.body.details).toStrictEqual({ reason: 'invalid-content-length' });
        expect(mockUploadVolumeFile).not.toHaveBeenCalled();
      },
    );
  });

  describe('request validation', () => {
    test.each([
      ['no Content-Type', undefined],
      ['JSON', 'application/json'],
      ['a form post', 'application/x-www-form-urlencoded'],
    ])('answers 415 for %s', async (_label, contentType) => {
      const res = createResponse();

      await uploadHandler()(upload({ headers: { 'content-type': contentType } }), res);

      expect(res.statusCode).toBe(415);
      expect(res.body.details).toStrictEqual({ reason: 'unsupported-media-type' });
      expect(mockUploadVolumeFile).not.toHaveBeenCalled();
    });

    test('accepts the octet-stream type in any case, with parameters', async () => {
      const res = createResponse();

      await uploadHandler()(
        upload({ headers: { 'content-type': 'Application/Octet-Stream; charset=binary' } }),
        res,
      );

      expect(res.statusCode).toBe(201);
    });

    test.each([
      ['a traversal', { path: '/a/../../etc/passwd' }, 'invalid-path'],
      ['an encoded traversal', { path: '%2e%2e/etc/passwd' }, 'invalid-path'],
      ['a NUL byte', { path: '/a\0b' }, 'invalid-path'],
      ['a repeated path', { path: ['/a', '/b'] }, 'invalid-path'],
      ['the volume root', { path: '/' }, 'invalid-filename'],
      ['no path', { path: undefined }, 'invalid-filename'],
      ['a name over 255 bytes', { path: `/${'a'.repeat(256)}` }, 'invalid-filename'],
      ['a repeated overwrite', { overwrite: ['true', 'false'] }, 'invalid-query'],
      ['an overwrite that is not a boolean', { overwrite: 'yes' }, 'invalid-query'],
      ['a repeated watcher', { watcher: ['a', 'b'] }, 'invalid-query'],
    ])('rejects %s with a 400 before touching Docker', async (_label, query, reason) => {
      const res = createResponse();

      await uploadHandler()(upload({ query }), res);

      expect(res.statusCode).toBe(400);
      expect(res.body.details).toStrictEqual({ reason });
      expect(res.setHeader).toHaveBeenCalledWith('Connection', 'close');
      expect(mockUploadVolumeFile).not.toHaveBeenCalled();
    });

    test.each(['', '..', 'a/b', '-lead', 'x'.repeat(256)])(
      'rejects the volume name %j',
      async (name) => {
        const res = createResponse();

        await uploadHandler()(upload({ params: { name } }), res);

        expect(res.statusCode).toBe(400);
        expect(res.body.details).toStrictEqual({ reason: 'invalid-volume-name' });
        expect(mockUploadVolumeFile).not.toHaveBeenCalled();
      },
    );
  });

  describe('watcher selection', () => {
    test('answers 501 for an agent-hosted watcher and uploads nothing', async () => {
      mockGetWatchers.mockReturnValue({
        'docker.local': watcher('local'),
        'edge1.docker.remote': watcher('remote', { agent: 'edge1' }),
      });

      for (const requested of ['remote', 'edge1.docker.remote']) {
        const res = createResponse();
        await uploadHandler()(upload({ query: { watcher: requested } }), res);
        expect(res.statusCode).toBe(501);
        expect(res.body.details).toStrictEqual({ reason: 'agent-watcher-unsupported' });
      }
      expect(mockUploadVolumeFile).not.toHaveBeenCalled();
      expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    });

    test('requires ?watcher= with several local watchers and uses the one named', async () => {
      const edgeApi = { tag: 'edge-docker-api' };
      mockGetWatchers.mockReturnValue({
        'docker.local': watcher('local'),
        'docker.edge': watcher('edge', { dockerApi: edgeApi }),
      });

      const ambiguous = createResponse();
      await uploadHandler()(upload(), ambiguous);
      expect(ambiguous.statusCode).toBe(400);
      expect(ambiguous.body.details).toStrictEqual({ reason: 'watcher-required' });

      const named = createResponse();
      await uploadHandler()(upload({ query: { watcher: 'edge' } }), named);
      expect(named.statusCode).toBe(201);
      expect(mockUploadVolumeFile.mock.calls[0]?.[0]).toBe(edgeApi);
      expect(named.body.watcher).toBe('edge');
    });
  });
});
