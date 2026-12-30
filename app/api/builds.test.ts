import type { AddressInfo } from 'node:net';
import express from 'express';
import { BuildError } from '../image-builds/errors.js';
import { BuildRequestError } from '../image-builds/request.js';
import { init, SESSION_REQUIRED_MESSAGE } from './builds.js';

const mocks = vi.hoisted(() => ({
  manager: {} as Record<string, ReturnType<typeof vi.fn>>,
  managerArgs: [] as any[],
  role: 'admin',
  watcherStop: undefined as ((watcher: unknown) => void) | undefined,
  forget: vi.fn(),
  stream: vi.fn(),
  configuration: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: mocks.warn, debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../image-builds/manager.js', () => ({
  BuildManager: class {
    constructor(...args: unknown[]) {
      mocks.managerArgs = args;
      Object.assign(this, mocks.manager);
    }
  },
}));
vi.mock('../configuration/index.js', () => ({ getServerConfiguration: mocks.configuration }));
vi.mock('../registry/index.js', () => ({ getState: () => ({ watcher: {}, registry: {} }) }));
vi.mock('../event/index.js', () => ({
  registerWatcherStop: (handler: (watcher: unknown) => void) => {
    mocks.watcherStop = handler;
    return mocks.forget;
  },
}));
vi.mock('./builds-stream.js', () => ({ streamBuildLog: mocks.stream }));
vi.mock('./principal-role.js', () => ({ resolveHumanRole: () => mocks.role }));
vi.mock('./authz-denial.js', () => ({ recordAuthzDenial: vi.fn() }));

let server: ReturnType<express.Express['listen']>;
let base: string;
let principal: unknown;

function createManager() {
  return {
    dispose: vi.fn(),
    recover: vi.fn(),
    checkBases: vi.fn(async () => undefined),
    capabilities: vi.fn(async () => ({ enabled: true })),
    list: vi.fn(() => ({ data: [], total: 0, hasMore: false })),
    start: vi.fn(async () => ({ id: 'b1' })),
    view: vi.fn(async (id: string) => ({ id })),
    log: vi.fn(() => ({ data: [], truncated: false })),
    logText: vi.fn(() => '<script>\n'),
    cancel: vi.fn(),
    push: vi.fn(async () => ({ id: 'p1' })),
    tag: vi.fn(async () => undefined),
    rebuild: vi.fn(async () => ({ id: 'b2' })),
    remove: vi.fn(),
    recreate: vi.fn(async () => [
      { containerId: 'c1', name: 'web', operationId: 'op-1' },
      { containerId: 'c2', name: 'db', error: 'Update mode is notify' },
    ]),
  };
}

beforeEach(async () => {
  mocks.role = 'admin';
  mocks.manager = createManager();
  mocks.configuration.mockReturnValue({
    feature: { imagebuilds: true, containeractions: true },
    imagebuilds: {},
  });
  mocks.stream.mockImplementation((_req, res) => res.status(200).end('stream'));
  principal = { kind: 'session', username: 'ann' };
  const app = express();
  app.use((req, _res, next) => {
    req.principal = principal as never;
    next();
  });
  app.use('/builds', init());
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/builds`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function call(method: string, path: string, body?: unknown) {
  return fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const ROUTES: [string, string][] = [
  ['GET', '/capabilities'],
  ['GET', '/'],
  ['POST', '/'],
  ['GET', '/b1'],
  ['GET', '/b1/log'],
  ['GET', '/b1/log.txt'],
  ['GET', '/b1/log/stream'],
  ['POST', '/b1/cancel'],
  ['POST', '/b1/push'],
  ['POST', '/b1/recreate'],
  ['POST', '/b1/tag'],
  ['POST', '/b1/rebuild'],
  ['DELETE', '/b1'],
];

const newBuild = {
  hostId: 'docker.local',
  source: { type: 'dockerfile', dockerfile: 'FROM alpine' },
  tag: 'me/app:1',
};

describe('who may use image builds', () => {
  test.each([
    ['a Basic header', { kind: 'basic', username: 'ann', identity: {} }],
    ['a bearer token', { kind: 'oidc', username: 'ann' }],
    ['anonymous access', { kind: 'anonymous', username: 'anonymous', role: 'admin' }],
    ['an admin API key', { kind: 'api-key', username: 'k', keyId: 'k', scopes: ['admin'] }],
  ])('refuses %s on every route', async (_name, caller) => {
    principal = caller;

    for (const [method, path] of ROUTES) {
      expect((await call(method, path)).status, `${method} ${path}`).toBe(403);
    }
    expect(mocks.manager.start).not.toHaveBeenCalled();
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  test('refuses a signed-in user who is not an admin', async () => {
    mocks.role = 'viewer';

    for (const [method, path] of ROUTES) {
      expect((await call(method, path)).status, `${method} ${path}`).toBe(403);
    }
  });

  test('says what is needed', async () => {
    principal = { kind: 'basic', username: 'ann', identity: {} };

    await expect((await call('GET', '/')).json()).resolves.toMatchObject({
      error: SESSION_REQUIRED_MESSAGE,
    });
  });
});

describe('routes', () => {
  test('reads capabilities, lists with bounds and reads one build', async () => {
    await expect((await call('GET', '/capabilities')).json()).resolves.toEqual({ enabled: true });
    await call('GET', '/');
    await call('GET', '/?limit=9999&offset=5');
    await call('GET', '/?limit=0&offset=-1');
    expect(mocks.manager.list.mock.calls).toEqual([
      [50, 0],
      [200, 5],
      [1, 0],
    ]);
    const response = await call('GET', '/b1');
    expect(response.headers.get('cache-control')).toContain('no-store');
    await expect(response.json()).resolves.toEqual({ data: { id: 'b1' } });
    await expect((await call('GET', '/b1/log')).json()).resolves.toEqual({
      data: [],
      truncated: false,
    });
    await expect((await call('GET', '/b1/log/stream')).text()).resolves.toBe('stream');
  });

  test('downloads the log as an attachment of plain text', async () => {
    const response = await call('GET', '/b1%22x/log.txt');

    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="build-b1x.log"',
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(response.text()).resolves.toBe('<script>\n');
  });

  const recreateBody = {
    imageId: `sha256:${'a'.repeat(64)}`,
    containers: ['b'.repeat(64)],
  };

  test('refuses a recreation while container actions are disabled', async () => {
    mocks.configuration.mockReturnValue({
      feature: { imagebuilds: true, containeractions: false },
      imagebuilds: {},
    });

    const refused = await call('POST', '/b1/recreate', recreateBody);

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({
      error: 'Container actions are disabled',
    });
    expect(mocks.manager.recreate).not.toHaveBeenCalled();
  });

  const buildsDisabled =
    'Image builds are disabled. Set DD_SERVER_FEATURE_IMAGEBUILDS=true to enable them';

  test.each([
    ['start with an empty object', '/', {}, 'start'],
    ['push with no body', '/b1/push', undefined, 'push'],
    ['push with an invalid body', '/b1/push', { tag: 1 }, 'push'],
    [
      'push with a valid body',
      '/b1/push',
      { registryId: 'custom.main', repository: 'team/app', tag: '1' },
      'push',
    ],
    ['tag with an invalid body', '/b1/tag', { replace: {} }, 'tag'],
    ['rebuild with an invalid body', '/b1/rebuild', { pull: 'yes' }, 'rebuild'],
    ['recreate with an empty object', '/b1/recreate', {}, 'recreate'],
  ] as const)(
    'answers 403 on %s when image builds are disabled',
    async (_label, path, body, action) => {
      mocks.configuration.mockReturnValue({
        feature: { imagebuilds: false, containeractions: true },
        imagebuilds: {},
      });
      mocks.manager[action].mockRejectedValue(new BuildError(403, 'forbidden', buildsDisabled));

      const refused = await call('POST', path, body);

      expect([refused.status, await refused.json()]).toEqual([
        403,
        { error: buildsDisabled, code: 'forbidden' },
      ]);
      expect(mocks.manager[action]).not.toHaveBeenCalled();
    },
  );

  test('recreates the confirmed containers as the signed-in user, one result each', async () => {
    const accepted = await call('POST', '/b1/recreate', recreateBody);

    expect(accepted.status).toBe(202);
    await expect(accepted.json()).resolves.toEqual({
      data: [
        { containerId: 'c1', name: 'web', operationId: 'op-1' },
        { containerId: 'c2', name: 'db', error: 'Update mode is notify' },
      ],
    });
    expect(mocks.manager.recreate).toHaveBeenCalledWith('b1', recreateBody, 'ann');
  });

  test('answers 409 when every container is rejected', async () => {
    mocks.manager.recreate.mockResolvedValue([
      { containerId: 'c1', name: 'web', error: 'Update mode is notify' },
      { containerId: 'c2', name: 'db', error: 'Another reason' },
    ]);

    const rejected = await call('POST', '/b1/recreate', recreateBody);

    expect(rejected.status).toBe(409);
    await expect(rejected.json()).resolves.toMatchObject({ error: 'Update mode is notify' });
  });

  test('refuses a recreate request that names an image reference', async () => {
    const response = await call('POST', '/b1/recreate', { ...recreateBody, image: 'me/app:1' });

    expect(response.status).toBe(400);
    expect(mocks.manager.recreate).not.toHaveBeenCalled();
  });

  test('starts, cancels, pushes, tags, rebuilds and removes as the signed-in user', async () => {
    const started = await call('POST', '/', newBuild);
    expect(started.status).toBe(202);
    await expect(started.json()).resolves.toEqual({ data: { id: 'b1' } });
    expect(mocks.manager.start).toHaveBeenCalledWith(
      expect.objectContaining({ tag: 'me/app:1' }),
      'ann',
    );

    expect((await call('POST', '/b1/cancel')).status).toBe(202);
    expect(mocks.manager.cancel).toHaveBeenCalledWith('b1');

    const pushed = await call('POST', '/b1/push', {
      registryId: 'custom.main',
      repository: 'team/app',
      tag: '1',
    });
    expect(pushed.status).toBe(202);
    await expect(pushed.json()).resolves.toEqual({ data: { id: 'p1' } });

    const tagged = await call('POST', '/b1/tag', {
      replace: { imageId: `sha256:${'a'.repeat(64)}` },
    });
    expect(tagged.status).toBe(200);
    expect(mocks.manager.tag).toHaveBeenCalledWith('b1', `sha256:${'a'.repeat(64)}`);

    const rebuilt = await call('POST', '/b1/rebuild');
    expect(rebuilt.status).toBe(202);
    await expect(rebuilt.json()).resolves.toEqual({ data: { id: 'b2' } });
    expect(mocks.manager.rebuild).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({ pull: true }),
      'ann',
    );

    expect((await call('DELETE', '/b1')).status).toBe(204);
  });

  test('takes a body larger than the usual API limit', async () => {
    const files = [{ path: 'big.txt', content: '\n'.repeat(190 * 1024) }];

    const response = await call('POST', '/', {
      ...newBuild,
      source: { ...newBuild.source, files },
    });

    expect(response.status).toBe(202);
  });

  test('answers refusals with their status and code', async () => {
    mocks.manager.start
      .mockRejectedValueOnce(new BuildRequestError('bad tag'))
      .mockRejectedValueOnce(new BuildError(409, 'image-tag-exists', 'taken', { imageId: 'x' }))
      .mockRejectedValueOnce(new Error('socket\nhang up'));

    const bad = await call('POST', '/', newBuild);
    expect([bad.status, await bad.json()]).toEqual([
      400,
      { error: 'bad tag', code: 'bad-request' },
    ]);
    const taken = await call('POST', '/', newBuild);
    expect([taken.status, await taken.json()]).toEqual([
      409,
      { error: 'taken', code: 'image-tag-exists', details: { imageId: 'x' } },
    ]);
    const broken = await call('POST', '/', newBuild);
    expect(broken.status).toBe(500);
    await expect(broken.json()).resolves.toMatchObject({ error: 'Unable to start the build' });
    expect(mocks.warn).toHaveBeenCalledWith('Unable to start the build (sockethang up)');
  });
});

describe('wiring', () => {
  test('recovers at start, reads settings live and checks bases after a scan', () => {
    const [getState, getSettings] = mocks.managerArgs;

    expect(mocks.manager.recover).toHaveBeenCalled();
    expect(getState()).toEqual({ watcher: {}, registry: {} });
    expect(getSettings()).toEqual({ enabled: true, timeoutMinutes: 60, history: 100 });
    mocks.configuration.mockReturnValue({
      feature: {},
      imagebuilds: { timeout: 5, history: 7 },
    });
    expect(getSettings()).toEqual({ enabled: false, timeoutMinutes: 5, history: 7 });

    mocks.watcherStop?.('watcher');
    expect(mocks.manager.checkBases).toHaveBeenCalledWith('watcher');
  });

  test('lets go of the previous manager when initialised again', () => {
    const previous = mocks.manager;

    init();

    expect(previous.dispose).toHaveBeenCalled();
    expect(mocks.forget).toHaveBeenCalled();
  });
});
