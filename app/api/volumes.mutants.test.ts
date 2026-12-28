/**
 * What a caller of the volume browser API sees, over a loopback listener with
 * the real router and limiters. The volume library is replaced, so each request
 * shows which Docker client it would have been run against.
 */
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import express from 'express';
import * as volumesRouter from './volumes.js';

const { getState, audit, list, open, upload } = vi.hoisted(() => ({
  getState: vi.fn(),
  audit: vi.fn(),
  list: vi.fn(),
  open: vi.fn(),
  upload: vi.fn(),
}));
vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../registry/index.js', () => ({ getState }));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: audit }));
vi.mock('../configuration/index.js', () => ({ getServerConfiguration: () => ({}) }));
vi.mock('../volumes/browser.js', () => ({
  listVolumeFiles: list,
  openVolumeDownload: open,
  uploadVolumeFile: upload,
  getMaxDownloadBytes: () => 1024,
  getMaxUploadBytes: () => 1024,
}));

const LOCAL_API = { tag: 'local' };
const EDGE_API = { tag: 'edge' };

function watcher(name: string, extra: Record<string, unknown> = {}) {
  return { type: 'docker', name, dockerApi: LOCAL_API, ...extra };
}

function watchers(entries: Record<string, unknown>) {
  getState.mockReturnValue({ watcher: entries });
}

const UPLOAD_HEADERS = { 'Content-Type': 'application/octet-stream', 'Content-Length': '5' };

const ROUTES = [
  { route: 'listing', method: 'GET', suffix: 'files', library: list, path: '' },
  { route: 'download', method: 'GET', suffix: 'download', library: open, path: '' },
  { route: 'upload', method: 'PUT', suffix: 'files', library: upload, path: '/a.txt' },
];

describe('volume browser API responses', () => {
  let server: http.Server;
  let port: number;
  // Each limiter is keyed by client address, so a request gets an address of its
  // own unless a test is counting against one.
  let addressSerial = 0;

  beforeAll(async () => {
    const app = express();
    app.set('trust proxy', true);
    app.use('/volumes', volumesRouter.init());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
    port = address.port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    vi.resetAllMocks();
    watchers({ 'docker.local': watcher('local') });
    list.mockResolvedValue({ path: '/', entries: [], truncated: false, inUse: false });
    open.mockImplementation(async () => download());
    upload.mockResolvedValue({ replaced: false, inUse: false });
  });

  function download(extra: Record<string, unknown> = {}) {
    return {
      lease: { release: vi.fn(), signal: new AbortController().signal },
      stream: Readable.from([Buffer.from('bytes')]),
      transforms: [],
      filename: 'data.tar',
      contentType: 'application/x-tar',
      ...extra,
    };
  }

  function send(method: string, path: string, headers: Record<string, string> = {}) {
    addressSerial += 1;
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>(
      (resolve, reject) => {
        const request = http.request(
          {
            host: '127.0.0.1',
            port,
            method,
            path: `/volumes/${path}`,
            agent: false,
            headers: {
              'X-Forwarded-For': `10.0.${addressSerial >> 8}.${addressSerial & 255}`,
              ...headers,
            },
          },
          (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
              text += chunk;
            });
            response.on('error', reject);
            response.on('end', () =>
              resolve({ status: response.statusCode as number, headers: response.headers, text }),
            );
          },
        );
        request.on('error', reject);
        request.end(method === 'PUT' ? 'hello' : undefined);
      },
    );
  }

  async function call(
    { method, suffix, path }: (typeof ROUTES)[number],
    query = '',
    headers: Record<string, string> = method === 'PUT' ? UPLOAD_HEADERS : {},
  ) {
    const response = await send(method, `data/${suffix}?path=${path}${query}`, headers);
    return {
      ...response,
      body: response.headers['content-type']?.includes('json') ? JSON.parse(response.text) : {},
    };
  }

  const [listing, downloading, uploading] = ROUTES;

  function expectNothingDone() {
    expect(list).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  }

  describe.each(ROUTES)('the $route route', (route) => {
    test('runs on the watcher named in the query', async () => {
      watchers({
        'docker.local': watcher('local'),
        'docker.edge': watcher('edge', { dockerApi: EDGE_API }),
      });

      const { status } = await call(route, '&watcher=edge');

      expect(status).toBeLessThan(300);
      expect(route.library.mock.calls[0]?.[0]).toBe(EDGE_API);
    });

    test('refuses a repeated watcher and names the parameter', async () => {
      const { status, body } = await call(route, '&watcher=local&watcher=local');

      expect(status).toBe(400);
      expect(body.details).toStrictEqual({ reason: 'invalid-query' });
      expect(body.error).toContain('watcher');
      expectNothingDone();
    });
  });

  test.each([
    { route: downloading, parameter: 'format', query: '&format=raw&format=raw' },
    { route: downloading, parameter: 'format', query: '&format=zip' },
    { route: uploading, parameter: 'overwrite', query: '&overwrite=true&overwrite=true' },
    { route: uploading, parameter: 'overwrite', query: '&overwrite=yes' },
  ])('refuses $query and names the $parameter parameter', async ({ route, parameter, query }) => {
    const { status, body } = await call(route, query);

    expect(status).toBe(400);
    expect(body.details).toStrictEqual({ reason: 'invalid-query' });
    expect(body.error).toContain(parameter);
    expectNothingDone();
  });

  test('says the volume name is what is wrong', async () => {
    const response = await send('GET', '-bad/files');

    expect(response.status).toBe(400);
    expect(JSON.parse(response.text).error).toMatch(/volume name/i);
    expectNothingDone();
  });

  test('lists the local watchers to choose from in alphabetical order', async () => {
    watchers({
      'docker.zulu': watcher('zulu'),
      'docker.alpha': watcher('alpha'),
      'docker.mike': watcher('mike'),
    });

    const { status, body } = await call(listing);

    expect(status).toBe(400);
    expect(body.error).toContain('alpha, mike, zulu');
    expectNothingDone();
  });

  test.each([
    {
      refusal: 'an unknown watcher beside an agent-hosted one',
      entries: {
        'docker.local': watcher('local'),
        'e.docker.far': watcher('far', { agent: 'e' }),
      },
      query: '&watcher=nope',
      status: 404,
      reason: 'watcher-not-found',
      says: /watcher not found/i,
    },
    {
      refusal: 'an agent-hosted watcher',
      entries: { 'e.docker.far': watcher('far', { agent: 'e' }) },
      query: '&watcher=far',
      status: 501,
      reason: 'agent-watcher-unsupported',
      says: /agent/i,
    },
    {
      refusal: 'a watcher whose Docker client is null',
      entries: { 'docker.local': watcher('local', { dockerApi: null }) },
      query: '',
      status: 501,
      reason: 'watcher-not-ready',
      says: /Docker connection/i,
    },
  ])('refuses $refusal with a reason a person can read', async (refused) => {
    watchers(refused.entries);

    const { status, body } = await call(listing, refused.query);

    expect(status).toBe(refused.status);
    expect(body.details).toStrictEqual({ reason: refused.reason });
    expect(body.error).toMatch(refused.says);
    expectNothingDone();
  });

  test.each(['Application/Octet-Stream', 'application/octet-stream ; charset=binary'])(
    'accepts an upload sent as %s',
    async (contentType) => {
      const { status } = await call(uploading, '', {
        ...UPLOAD_HEADERS,
        'Content-Type': contentType,
      });

      expect(status).toBe(201);
      expect(upload).toHaveBeenCalledTimes(1);
    },
  );

  test.each([
    {
      refusal: 'without the binary content type',
      headers: { 'Content-Type': 'text/plain', 'Content-Length': '5' },
      status: 415,
      says: /Content-Type/,
    },
    {
      refusal: 'without a length',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Transfer-Encoding': 'chunked',
      },
      status: 411,
      says: /Content-Length/,
    },
    {
      refusal: 'with an overlong length header',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '0000000000000005',
      },
      status: 400,
      says: /Content-Length/,
    },
  ])('refuses an upload $refusal and says why', async (refused) => {
    const response = await call(uploading, '', refused.headers);

    expect(response.status).toBe(refused.status);
    expect(response.body.error).toMatch(refused.says);
    expect(response.headers.connection).toBe('close');
    expectNothingDone();
  });

  test('drops the connection when a download cannot be piped to the client', async () => {
    const stage = new PassThrough();
    stage.destroy();
    const opened = download({ transforms: [stage] });
    open.mockResolvedValue(opened);

    await expect(call(downloading)).rejects.toThrow();
    expect(opened.lease.release).toHaveBeenCalledTimes(1);
  });

  test.each(ROUTES)(
    'the $route route announces its request budget and explains running out of it',
    async (route) => {
      const client = { 'X-Forwarded-For': `192.0.2.${ROUTES.indexOf(route) + 1}` };
      const headers = { ...(route.method === 'PUT' ? UPLOAD_HEADERS : {}), ...client };

      const first = await call(route, '', headers);
      const remaining = Number(first.headers['ratelimit-remaining']);

      expect(remaining).toBe(Number(first.headers['ratelimit-limit']) - 1);
      expect(first.headers).not.toHaveProperty('x-ratelimit-limit');
      expect(first.headers).not.toHaveProperty('x-ratelimit-remaining');

      for (let used = 0; used < remaining; used += 1) {
        await call(route, '', headers);
      }
      route.library.mockClear();
      const refused = await call(route, '', headers);

      expect(refused.status).toBe(429);
      expect(refused.text).toMatch(/rate limit exceeded/i);
      expect(route.library).not.toHaveBeenCalled();
    },
  );
});
