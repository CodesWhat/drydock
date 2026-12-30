/**
 * What a caller of the images API sees, over a loopback listener with the real
 * router. Each watcher gets a stand-in Docker client that, like the daemon,
 * only lists stopped containers when asked for all of them.
 */
import http from 'node:http';
import express from 'express';
import * as imagesRouter from './images.js';

const { getState, audit } = vi.hoisted(() => ({ getState: vi.fn(), audit: vi.fn() }));
vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../registry/index.js', () => ({ getState }));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: audit }));
vi.mock('../configuration/index.js', () => ({
  getServerConfiguration: () => ({ feature: { containeractions: true } }),
}));

const image = (id: string, size = 1000) => ({
  Id: id,
  RepoTags: ['app:latest'],
  RepoDigests: [],
  Size: size,
  SharedSize: 0,
  Created: 1_700_000_000,
});

function fakeDocker() {
  const state = {
    images: [] as ReturnType<typeof image>[],
    containers: [] as { ImageID: string; State: string; Created: number }[],
  };
  return Object.assign(state, {
    listImages: vi.fn(async () => state.images),
    listContainers: vi.fn(async (options?: { all?: boolean }) =>
      state.containers.filter((container) => options?.all || container.State === 'running'),
    ),
    pruneImages: vi.fn(async () => ({ ImagesDeleted: [], SpaceReclaimed: 0 })),
  });
}

describe('images API responses', () => {
  let server: http.Server;
  let baseUrl: string;
  let local: ReturnType<typeof fakeDocker>;
  let agent: ReturnType<typeof fakeDocker>;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/images', imagesRouter.init());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
    baseUrl = `http://127.0.0.1:${address.port}/images`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    local = fakeDocker();
    agent = fakeDocker();
    getState.mockReturnValue({
      watcher: {
        'docker.local': { type: 'docker', name: 'local', dockerApi: local },
        'edge.docker.remote': { type: 'docker', name: 'remote', agent: 'edge', dockerApi: agent },
        'old.docker.legacy': { type: 'docker', name: 'legacy', agent: 'old' },
      },
    });
  });

  // A crashed handler answers with an HTML page, which has no JSON to read.
  async function read(response: Response) {
    const json = response.headers.get('content-type')?.includes('json');
    return { status: response.status, body: json ? await response.json() : {} };
  }

  async function get(path: string) {
    const response = await fetch(`${baseUrl}${path}`);
    return read(response);
  }

  async function prune(
    body: unknown,
    headers: Record<string, string> = { 'X-DD-Confirm-Action': 'image-prune' },
  ) {
    const response = await fetch(`${baseUrl}/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return read(response);
  }

  const preview = (host: string) => get(`/prune-preview?host=${host}&mode=unused`);
  const pruneHost = (host: string) => prune({ host, mode: 'unused' });
  const operations = [
    { operation: 'preview', run: preview, method: 'listImages' as const },
    { operation: 'prune', run: pruneHost, method: 'pruneImages' as const },
  ];

  describe('an image used only by a stopped container', () => {
    beforeEach(() => {
      local.images = [image('sha256:kept')];
      local.containers = [{ ImageID: 'sha256:kept', State: 'exited', Created: 1_700_000_100 }];
    });

    test('is listed as in use', async () => {
      const { body } = await get('?host=docker.local');

      expect(body.data).toMatchObject([{ id: 'sha256:kept', containers: 1 }]);
      expect(local.listContainers).toHaveBeenCalledWith({ all: true });
    });

    test('is not counted as reclaimable by the preview', async () => {
      const { body } = await preview('docker.local');

      expect(body).toMatchObject({ images: 0, reclaimable: 0 });
      expect(local.listContainers).toHaveBeenCalledWith({ all: true });
    });
  });

  test('names the agent on the images an agent reported, and on no others', async () => {
    local.images = [image('sha256:here', 2)];
    agent.images = [image('sha256:there', 1)];

    const { body } = await get('');

    expect(body.data[0]).not.toHaveProperty('agent');
    expect(body.data[1]).toMatchObject({ id: 'sha256:there', watcher: 'remote', agent: 'edge' });
  });

  test('orders images from all hosts largest first, then by id', async () => {
    local.images = [image('sha256:aaa', 100), image('sha256:mmm', 500)];
    agent.images = [image('sha256:zzz', 900), image('sha256:bbb', 500)];

    const { body } = await get('');

    expect(body.data.map((item: { id: string }) => item.id)).toStrictEqual([
      'sha256:zzz',
      'sha256:bbb',
      'sha256:mmm',
      'sha256:aaa',
    ]);
  });

  describe.each(operations)('a failed $operation', ({ run, method }) => {
    test('on an agent host reads a 504 status as a timeout whatever it says', async () => {
      agent[method].mockRejectedValue(
        Object.assign(new Error('upstream gave up'), { statusCode: 504 }),
      );

      const { status, body } = await run('edge.docker.remote');

      expect(status).toBe(504);
      expect(body.details).toStrictEqual({ reason: 'timeout' });
    });

    test('on an agent host answers with the error when its body is null', async () => {
      agent[method].mockRejectedValue(Object.assign(new Error('bad gateway body'), { json: null }));

      const { status, body } = await run('edge.docker.remote');

      expect(status).toBe(500);
      expect(body).toStrictEqual({ error: 'bad gateway body', code: 'internal-error' });
    });

    test.each([null, undefined])('on an agent host survives a rejection of %s', async (value) => {
      agent[method].mockRejectedValue(value);

      const { status, body } = await run('edge.docker.remote');

      expect(status).toBe(500);
      expect(body).toStrictEqual({ error: 'unknown error', code: 'internal-error' });
    });

    test.each([
      ['a 504 status', { statusCode: 504 }],
      ['a 502 status', { statusCode: 502 }],
      ['an agent reason', { json: { reason: 'agent-unreachable' } }],
      ['timeout wording', {}],
    ])('on a local host with %s is never blamed on an agent', async (_label, extra) => {
      local[method].mockRejectedValue(Object.assign(new Error('docker timed out'), extra));

      const { status, body } = await run('docker.local');

      expect(status).toBe(500);
      expect(body).toStrictEqual({ error: 'docker timed out', code: 'internal-error' });
    });
  });

  test.each([
    ['list of an unknown host', () => get('?host=docker.gone'), 404],
    ['list of an unsupported host', () => get('?host=old.docker.legacy'), 501],
    ['preview without a host', () => get('/prune-preview?mode=unused'), 400],
    ['preview with a repeated host', () => preview('docker.local&host=docker.local'), 400],
    ['preview with a bad mode', () => get('/prune-preview?host=docker.local&mode=all'), 400],
    ['unconfirmed prune', () => prune({ host: 'docker.local', mode: 'unused' }, {}), 428],
    ['prune without a host', () => prune({ mode: 'unused' }), 400],
    ['prune with a bad mode', () => prune({ host: 'docker.local', mode: 'all' }), 400],
    ['prune of an unknown host', () => pruneHost('docker.gone'), 404],
    ['prune of an unsupported host', () => pruneHost('old.docker.legacy'), 501],
  ])('a refused %s touches neither Docker nor the audit log', async (_label, run, expected) => {
    const { status } = await run();

    expect(status).toBe(expected);
    for (const docker of [local, agent]) {
      expect(docker.listImages).not.toHaveBeenCalled();
      expect(docker.listContainers).not.toHaveBeenCalled();
      expect(docker.pruneImages).not.toHaveBeenCalled();
    }
    expect(audit).not.toHaveBeenCalled();
  });
});
