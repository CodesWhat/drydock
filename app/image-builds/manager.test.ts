import { PassThrough } from 'node:stream';
import { recordAuditEvent } from '../api/audit-events.js';
import { areContainerActionsEnabled } from '../api/container-update-dispatch.js';
import type { Database } from '../store/db/driver.js';
import * as store from '../store/image-build.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { requestBuildRecreate } from '../updates/request-build-recreate.js';
import * as dockerApi from './docker-api.js';
import {
  BuildManager,
  type BuildSettings,
  CANCEL_CONFIRM_MS,
  CANCEL_HOLD_MS,
  MESSAGES,
} from './manager.js';
import { encodeBytesField, encodeVarintField } from './protobuf.js';
import { validateBuildRecreate } from './recreate.js';
import type { RegistryComponent } from './registry-access.js';
import type { BuildRequest, RebuildRequest } from './request.js';
import { openBuildSession, type SessionServices } from './session.js';
import { shutdownImageBuilds } from './shutdown.js';
import type { BuildRecord } from './types.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../api/audit-events.js', () => ({ recordAuditEvent: vi.fn() }));
vi.mock('./docker-api.js', () => ({
  cancelBuild: vi.fn(),
  DOCKER_REQUEST_MS: 10_000,
  dockerEndpoint: vi.fn(),
  inspectImage: vi.fn(),
  listImageUsers: vi.fn(),
  pingBuilder: vi.fn(),
  pushImage: vi.fn(),
  readDaemonId: vi.fn(),
  removeImageName: vi.fn(),
  startBuild: vi.fn(),
  tagImage: vi.fn(),
}));
vi.mock('./session.js', () => ({ openBuildSession: vi.fn() }));
vi.mock('./recreate.js', () => ({ validateBuildRecreate: vi.fn() }));
vi.mock('../updates/request-build-recreate.js', () => ({ requestBuildRecreate: vi.fn() }));
vi.mock('../api/container-update-dispatch.js', () => ({
  areContainerActionsEnabled: vi.fn(() => true),
  CONTAINER_ACTIONS_DISABLED_MESSAGE: 'Container actions are disabled',
}));

const IMAGE = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const BASE_DIGEST = `sha256:${'c'.repeat(64)}`;
const PUSHED = `sha256:${'d'.repeat(64)}`;

let db: Database;
let images: Map<string, string>;
let builds: { query: Record<string, unknown>; context: Buffer; stream: PassThrough }[];
let pushes: { repository: string; tag: string; login: object; stream: PassThrough }[];
let services: SessionServices | undefined;
let closeSession: ReturnType<typeof vi.fn>;
let settings: BuildSettings;
let watchers: Record<string, any>;
let registries: Record<string, RegistryComponent>;
let manager: BuildManager;

/** Events the next build or push sends before ending, or undefined to stay open. */
let buildEvents: object[] | undefined;
let pushEvents: object[] | undefined;

function respond(stream: PassThrough, events: object[]) {
  stream.end(events.map((event) => `${JSON.stringify(event)}\n`).join(''));
}

function component(id: string, overrides: Partial<RegistryComponent> = {}): RegistryComponent {
  return {
    type: 'custom',
    name: id,
    configuration: { url: 'https://reg.test', login: 'me', password: 'registry-pass' },
    getId: () => `custom.${id}`,
    getAuthPull: async () => ({ username: 'me', password: 'registry-pass' }),
    normalizeImage: (image) => image,
    getImageManifestDigest: async () => ({ digest: OTHER }),
    ...overrides,
  };
}

const imageEvent = { id: 'moby.image.id', aux: { ID: IMAGE } };

/** A BuildKit status message with one log entry. */
function output(text: string) {
  const entry = Buffer.concat([
    encodeBytesField(1, 'vertex'),
    encodeVarintField(3, 1),
    encodeBytesField(4, `${text}\n`),
  ]);
  return { id: 'moby.buildkit.trace', aux: encodeBytesField(3, entry).toString('base64') };
}

function request(overrides: Partial<BuildRequest> = {}): BuildRequest {
  return {
    hostId: 'docker.local',
    source: { type: 'dockerfile', dockerfile: 'FROM alpine:3\nRUN true', files: [] },
    tag: 'me/app:1',
    buildArgs: {},
    target: null,
    noCache: false,
    pull: false,
    replaceImageId: null,
    rememberArgs: false,
    secrets: [],
    gitAuth: null,
    ...overrides,
  };
}

const gitSource: BuildRequest['source'] = {
  type: 'git',
  url: 'https://git.test/me/app.git',
  ref: 'main',
  subdirectory: 'docker',
  dockerfilePath: 'Dockerfile.prod',
};

function rebuildRequest(overrides: Partial<RebuildRequest> = {}): RebuildRequest {
  return {
    argValues: {},
    secrets: [],
    gitAuth: null,
    pull: true,
    replaceImageId: null,
    ...overrides,
  };
}

const audits = () =>
  vi.mocked(recordAuditEvent).mock.calls.map(([event]) => `${event.action} ${event.status}`);

async function settle(id: string): Promise<BuildRecord> {
  await vi.waitFor(() => {
    expect(store.getBuild(id)?.status).not.toMatch(/queued|running|cancelling/);
    expect(manager.journal(id)).toBeUndefined();
  });
  return store.getBuild(id) as BuildRecord;
}

async function build(overrides: Partial<BuildRequest> = {}): Promise<BuildRecord> {
  const started = await manager.start(request(overrides), 'admin');
  return settle(started.id);
}

const logText = (id: string) => manager.logText(id);

test('recreate preflight resolves the persisted build and its configured host', async () => {
  const record = await build();
  const ids = ['a'.repeat(64)];
  const plan = {
    buildId: record.id,
    hostId: record.hostId,
    tag: record.tag,
    imageId: IMAGE,
    targets: [],
  };
  vi.mocked(validateBuildRecreate).mockResolvedValue(plan);
  await expect(manager.validateRecreate(record.id, ids)).resolves.toEqual(plan);
  await expect(
    manager.validateRecreate(record.id, ids, watchers['docker.local'].dockerApi),
  ).resolves.toEqual(plan);
  await expect(manager.validateRecreate(record.id, ids, {})).rejects.toMatchObject({ status: 409 });
  expect(validateBuildRecreate).toHaveBeenCalledWith(
    record,
    watchers['docker.local'],
    ids,
    expect.any(Function),
  );

  delete watchers['docker.local'];
  await expect(manager.validateRecreate(record.id, ids)).rejects.toMatchObject({ status: 404 });
});

test.each([
  ['the tag was moved to another image', OTHER],
  ['the tag was removed', undefined],
])('recreate is not offered once %s', async (_name, tagged) => {
  const record = await build();
  images.set('me/app:kept', IMAGE);
  if (tagged) {
    images.set(record.tag, tagged);
  } else {
    images.delete(record.tag);
  }

  await expect(manager.view(record.id)).resolves.toMatchObject({
    actions: {
      push: { allowed: true },
      recreate: { allowed: false, reason: 'The tag no longer points to the built image' },
    },
  });
});

test('recreate is not offered when the tag cannot be read', async () => {
  const record = await build();
  const inspect = vi.mocked(dockerApi.inspectImage).getMockImplementation()!;
  vi.mocked(dockerApi.inspectImage).mockImplementation(async (docker, name) => {
    if (name === record.tag) throw new Error('down');
    return inspect(docker, name);
  });

  await expect(manager.view(record.id)).resolves.toMatchObject({
    actions: {
      recreate: { allowed: false, reason: 'The tag no longer points to the built image' },
    },
  });
});

test('recreate is not offered while container actions are disabled', async () => {
  const record = await build();
  vi.mocked(areContainerActionsEnabled).mockReturnValueOnce(false);

  await expect(manager.view(record.id)).resolves.toMatchObject({
    actions: {
      push: { allowed: true },
      recreate: { allowed: false, reason: 'Container actions are disabled' },
    },
  });
});

test('recreate validates the whole selection against the confirmed image before admission', async () => {
  const record = await build();
  const containers = ['a'.repeat(64), 'b'.repeat(64)];
  const plan = {
    buildId: record.id,
    hostId: record.hostId,
    tag: record.tag,
    imageId: IMAGE,
    targets: [],
  };
  const outcomes = [{ containerId: containers[0], name: 'web', operationId: 'op-1' }];
  vi.mocked(validateBuildRecreate).mockResolvedValue(plan);
  vi.mocked(requestBuildRecreate).mockResolvedValue(outcomes);

  await expect(
    manager.recreate(record.id, { imageId: IMAGE, containers }, 'admin'),
  ).resolves.toEqual(outcomes);

  expect(validateBuildRecreate).toHaveBeenCalledWith(
    record,
    watchers['docker.local'],
    containers,
    expect.any(Function),
  );
  expect(requestBuildRecreate).toHaveBeenCalledWith({
    plan,
    validate: expect.any(Function),
    actor: 'admin',
  });
  const { validate } = vi.mocked(requestBuildRecreate).mock.calls[0][0];
  await expect(
    validate(record.id, [containers[0]], watchers['docker.local'].dockerApi),
  ).resolves.toEqual(plan);
  await expect(validate(record.id, [containers[0]], {} as never)).rejects.toMatchObject({
    status: 409,
  });
});

test('recreate refuses another image, a busy build and a failed preflight before admission', async () => {
  const record = await build();
  const containers = ['a'.repeat(64)];
  const confirmed = { imageId: IMAGE, containers };

  await expect(
    manager.recreate(record.id, { imageId: OTHER, containers }, 'admin'),
  ).rejects.toMatchObject({ status: 409 });
  expect(validateBuildRecreate).not.toHaveBeenCalled();

  vi.mocked(validateBuildRecreate).mockRejectedValueOnce(new Error('The build tag moved'));
  await expect(manager.recreate(record.id, confirmed, 'admin')).rejects.toThrow('tag moved');

  buildEvents = undefined;
  pushEvents = undefined;
  await manager.push(
    record.id,
    { registryId: 'custom.main', repository: 'team/app', tag: '1', replaceImageId: null },
    'admin',
  );
  await expect(manager.recreate(record.id, confirmed, 'admin')).rejects.toMatchObject({
    status: 409,
    message: 'Something is running for this build',
  });

  settings.enabled = false;
  await expect(manager.recreate(record.id, confirmed, 'admin')).rejects.toBeInstanceOf(Error);
  expect(requestBuildRecreate).not.toHaveBeenCalled();
});

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  store.createCollections(db);
  images = new Map();
  builds = [];
  pushes = [];
  services = undefined;
  buildEvents = [imageEvent];
  pushEvents = [{ status: 'Pushed', id: 'layer' }, { aux: { Digest: PUSHED } }];
  settings = { enabled: true, timeoutMinutes: 60, history: 100 };
  watchers = {
    'docker.local': { type: 'docker', name: 'local', dockerApi: { version: vi.fn() } },
  };
  registries = { 'custom.main': component('main') };
  manager = new BuildManager(
    () => ({ watcher: watchers, registry: registries }),
    () => settings,
  );

  vi.mocked(dockerApi.pingBuilder).mockResolvedValue('buildkit');
  vi.mocked(dockerApi.dockerEndpoint).mockReturnValue(undefined);
  vi.mocked(dockerApi.readDaemonId).mockResolvedValue(undefined);
  vi.mocked(dockerApi.startBuild).mockImplementation(async (_docker, query, context, signal) => {
    const stream = new PassThrough();
    builds.push({ query, context, stream });
    images.set(query.t as string, IMAGE);
    signal.addEventListener('abort', () => stream.destroy(new Error('aborted')));
    if (buildEvents) {
      respond(stream, buildEvents);
    }
    return stream;
  });
  vi.mocked(dockerApi.pushImage).mockImplementation(
    async (_docker, repository, tag, login, signal) => {
      const stream = new PassThrough();
      pushes.push({ repository, tag, login, stream });
      signal.addEventListener('abort', () => stream.destroy(new Error('aborted')));
      if (pushEvents) {
        respond(stream, pushEvents);
      }
      return stream;
    },
  );
  vi.mocked(dockerApi.inspectImage).mockImplementation(async (_docker, name) => {
    const id = images.get(name) ?? ([...images.values()].includes(name) ? name : undefined);
    return id === undefined
      ? undefined
      : { Id: id, Size: 5, RepoDigests: [`alpine@${BASE_DIGEST}`] };
  });
  vi.mocked(dockerApi.tagImage).mockImplementation(async (_docker, id, repository, tag) => {
    images.set(`${repository}:${tag}`, id);
  });
  vi.mocked(dockerApi.removeImageName).mockImplementation(async (_docker, name) => {
    images.delete(name);
  });
  vi.mocked(dockerApi.listImageUsers).mockResolvedValue([{ id: 'c1', name: 'web', running: true }]);
  vi.mocked(dockerApi.cancelBuild).mockResolvedValue(undefined);
  closeSession = vi.fn();
  vi.mocked(openBuildSession).mockImplementation(async (_docker, given) => {
    services = given;
    return { id: 'session-1', close: closeSession };
  });
});

afterEach(async () => {
  manager.dispose();
  await manager.shutdown();
  store.clearCollectionForTesting();
  db.close();
});

describe('refusals', () => {
  test('refuses every change while the feature is off', async () => {
    settings.enabled = false;

    for (const call of [
      () => manager.start(request(), 'admin'),
      () => manager.rebuild('x', rebuildRequest(), 'admin'),
      () => manager.tag('x', null),
      () => manager.push('x', {} as never, 'admin'),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
    expect(() => manager.cancel('x')).toThrow(MESSAGES.disabled);
    expect(() => manager.remove('x')).toThrow(MESSAGES.disabled);
    await expect(manager.capabilities()).resolves.toEqual({
      enabled: false,
      reason: MESSAGES.disabled,
      hosts: [],
      registries: [],
    });
  });

  test('says what each host and registry offers', async () => {
    await expect(manager.capabilities()).resolves.toMatchObject({
      enabled: true,
      reason: null,
      hosts: [{ id: 'docker.local', builder: 'buildkit', push: { supported: true } }],
      registries: [{ id: 'custom.main', host: 'reg.test' }],
    });
  });

  test('checks the host and what it can do', async () => {
    watchers['edge.docker.x'] = { type: 'docker', name: 'x', agent: 'edge' };

    await expect(manager.start(request({ hostId: 'no' }), 'a')).rejects.toMatchObject({
      status: 404,
    });
    await expect(manager.start(request({ hostId: 'edge.docker.x' }), 'a')).rejects.toMatchObject({
      status: 422,
    });
    vi.mocked(dockerApi.pingBuilder).mockRejectedValueOnce(new Error('down'));
    await expect(manager.start(request(), 'a')).rejects.toMatchObject({ status: 503 });
    vi.mocked(dockerApi.pingBuilder).mockResolvedValue('classic');
    await expect(manager.start(request({ source: gitSource }), 'a')).rejects.toMatchObject({
      code: 'image-build-unsupported',
    });
    await expect(
      manager.start(request({ secrets: [{ id: 's', value: 'v' }] }), 'a'),
    ).rejects.toMatchObject({ code: 'image-build-unsupported' });
    expect(store.listBuilds(10, 0).total).toBe(0);
  });

  test('will not move a tag the request has not seen', async () => {
    images.set('me/app:1', OTHER);

    await expect(manager.start(request(), 'a')).rejects.toMatchObject({
      status: 409,
      code: 'image-tag-exists',
      details: { imageId: OTHER, containers: [{ id: 'c1', name: 'web', running: true }] },
    });

    const record = await build({ replaceImageId: OTHER });
    expect(record).toMatchObject({ status: 'succeeded', tagState: 'tagged' });
    expect(images.get('me/app:1')).toBe(IMAGE);
  });

  test('rejects new work after shutdown', async () => {
    await manager.shutdown();
    await expect(manager.start(request(), 'a')).rejects.toMatchObject({ status: 503 });
  });

  test('builds through a proxy without daemon metadata while a second host connects', async () => {
    watchers['docker.two'] = { type: 'docker', name: 'two', dockerApi: {} };
    const ready = Promise.withResolvers<void>();
    watchers['docker.two'].ensureRemoteAuthHeaders = () => ready.promise;
    const second = manager.start(request({ hostId: 'docker.two', tag: 'me/b:1' }), 'b');
    vi.mocked(dockerApi.readDaemonId).mockRejectedValueOnce(new Error('info denied'));
    try {
      await expect(build()).resolves.toMatchObject({ status: 'succeeded' });
    } finally {
      ready.resolve();
    }
    const other = await second;
    await expect(settle(other.id)).resolves.toMatchObject({ status: 'succeeded' });
  });

  test('rejects builds through two watcher aliases for one daemon', async () => {
    buildEvents = undefined;
    watchers['docker.alias'] = { type: 'docker', name: 'alias', dockerApi: {} };
    vi.mocked(dockerApi.readDaemonId).mockResolvedValue('engine');
    await manager.start(request(), 'a');
    await expect(manager.start(request({ hostId: 'docker.alias' }), 'b')).rejects.toMatchObject({
      code: 'image-build-busy',
    });
  });

  test('releases the host after a Docker preflight stops answering', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(dockerApi.pingBuilder).mockReturnValueOnce(new Promise(() => undefined));
      const refused = expect(manager.start(request(), 'admin')).rejects.toMatchObject({
        status: 503,
      });
      await vi.advanceTimersByTimeAsync(dockerApi.DOCKER_REQUEST_MS);
      await refused;
    } finally {
      vi.useRealTimers();
    }
    await expect(build()).resolves.toMatchObject({ status: 'succeeded' });
  });

  test('runs one operation per host and two in all', async () => {
    buildEvents = undefined;
    for (const name of ['two', 'three']) {
      watchers[`docker.${name}`] = { type: 'docker', name, dockerApi: {} };
    }

    await manager.start(request(), 'a');
    await expect(manager.start(request({ tag: 'me/b:1' }), 'a')).rejects.toMatchObject({
      code: 'image-build-busy',
    });
    await manager.start(request({ hostId: 'docker.two' }), 'a');
    await expect(manager.start(request({ hostId: 'docker.three' }), 'a')).rejects.toMatchObject({
      code: 'image-build-busy',
    });
  });
});

describe('building', () => {
  test('removes the owned tag when the stream drops before reporting the image ID', async () => {
    buildEvents = undefined;
    const started = await manager.start(request(), 'admin');
    await vi.waitFor(() => expect(builds).toHaveLength(1));
    expect(images.has(`drydock-build:${started.id}`)).toBe(true);
    builds[0].stream.destroy(new Error('Docker connection dropped'));
    await expect(settle(started.id)).resolves.toMatchObject({ status: 'failed', imageId: null });
    expect(images.has(`drydock-build:${started.id}`)).toBe(false);
  });

  test('tags the built image under the asked name and remembers the run', async () => {
    const record = await build({
      source: {
        type: 'dockerfile',
        dockerfile: 'FROM alpine:3',
        files: [{ path: 'conf/a.txt', content: 'side' }],
      },
      buildArgs: { KEY: 'argument-value' },
      target: 'final',
      noCache: true,
      pull: true,
    });

    expect(record).toMatchObject({
      status: 'succeeded',
      imageId: IMAGE,
      imageSize: 5,
      tagState: 'tagged',
      argNames: ['KEY'],
      argValues: null,
      actor: 'admin',
      finishedAt: expect.any(String),
    });
    expect(builds[0].query).toEqual({
      t: `drydock-build:${record.id}`,
      version: '2',
      buildid: record.id,
      rm: '1',
      forcerm: '1',
      buildargs: { KEY: 'argument-value' },
      target: 'final',
      nocache: '1',
      pull: '1',
      session: 'session-1',
    });
    expect(builds[0].context.includes('conf/a.txt')).toBe(true);
    expect(images.get('me/app:1')).toBe(IMAGE);
    expect(images.has(`drydock-build:${record.id}`)).toBe(false);
    expect(closeSession).toHaveBeenCalled();
    expect(audits()).toEqual(['image-build success']);
    expect(JSON.stringify(vi.mocked(recordAuditEvent).mock.calls)).not.toContain('argument-value');

    const view = await manager.view(record.id);
    expect(view).not.toHaveProperty('argValues');
    expect(view).toMatchObject({
      pushes: [],
      oldestSeq: 1,
      actions: {
        cancel: { allowed: false, reason: 'Nothing is running' },
        push: { allowed: true, reason: null },
        tag: { allowed: false },
        delete: { allowed: true },
        rebuild: { allowed: true },
        recreate: { allowed: true, reason: null },
      },
    });
    expect(view.cursor).toBeGreaterThan(0);
    expect(manager.list(10, 0)).toMatchObject({
      total: 1,
      hasMore: false,
      data: [{ id: record.id, baseChanged: false, lastPush: null }],
    });
    expect(manager.log(record.id).truncated).toBe(false);
    expect(logText(record.id)).toContain('Building me/app:1 on local with BuildKit');
  });

  test('builds with the classic builder and records the local base digest', async () => {
    vi.mocked(dockerApi.pingBuilder).mockResolvedValue('classic');
    images.set('docker.io/library/alpine:3', OTHER);
    buildEvents = [
      { stream: 'Step 1/2 : FROM alpine:3\n' },
      { stream: ' ---> abc\n' },
      { stream: 'Step 2/2 : RUN true\n' },
      { stream: 'hello\n' },
      { aux: { ID: IMAGE } },
    ];

    const record = await build();

    expect(record).toMatchObject({
      status: 'succeeded',
      builder: 'classic',
      bases: [{ reference: 'docker.io/library/alpine:3', digest: BASE_DIGEST }],
    });
    expect(builds[0].query).toMatchObject({ version: '1' });
    expect(openBuildSession).not.toHaveBeenCalled();
    expect(logText(record.id)).toContain('==> [2/2] RUN true\nhello\n');
  });

  test('sends a Git source as a remote context and scopes its login to the host', async () => {
    buildEvents = undefined;
    const started = await manager.start(
      request({ source: gitSource, gitAuth: { username: 'u', password: 'git-password' } }),
      'admin',
    );
    await vi.waitFor(() => expect(builds).toHaveLength(1));
    const header = `basic ${Buffer.from('u:git-password').toString('base64')}`;

    expect(builds[0].query).toMatchObject({
      remote: 'https://git.test/me/app.git#main:docker',
      dockerfile: 'Dockerfile.prod',
    });
    expect(builds[0].context).toHaveLength(0);
    expect(services?.secret('GIT_AUTH_HEADER.git.test')?.toString()).toBe(header);
    expect(services?.secret('GIT_AUTH_HEADER')).toBeUndefined();
    expect(services?.secret('GIT_AUTH_HEADER.other.test')).toBeUndefined();

    respond(builds[0].stream, [output(`git-password ${header}`), imageEvent]);
    const record = await settle(started.id);

    expect(record).toMatchObject({ status: 'succeeded', gitAuth: true, secretNames: [] });
    expect(logText(record.id)).toContain('[redacted] basic [redacted]');
    expect(logText(record.id)).not.toContain('git-password');
    expect(logText(record.id)).not.toContain(header.slice(6));
    expect(services?.secret('GIT_AUTH_HEADER.git.test')).toBeUndefined();
  });

  test.each([
    [null, null, 'https://git.test/a.git'],
    [null, 'dir', 'https://git.test/a.git#:dir'],
    ['v1', null, 'https://git.test/a.git#v1'],
  ])('joins ref %s and folder %s once', async (ref, subdirectory, remote) => {
    await build({
      source: {
        type: 'git',
        url: 'https://git.test/a.git',
        ref,
        subdirectory,
        dockerfilePath: null,
      },
    });

    expect(builds[0].query.remote).toBe(remote);
    expect(builds[0].query).not.toHaveProperty('dockerfile');
  });

  test('keeps secrets out of everything it stores', async () => {
    buildEvents = undefined;
    const started = await manager.start(
      request({ secrets: [{ id: 'npm', value: 'super-secret-value' }] }),
      'a',
    );
    await vi.waitFor(() => expect(builds).toHaveLength(1));
    expect(services?.secret('npm')?.toString()).toBe('super-secret-value');
    respond(builds[0].stream, [output('got super-secret-value'), imageEvent]);

    const record = await settle(started.id);

    expect(record.secretNames).toEqual(['npm']);
    expect(logText(record.id)).toContain('got [redacted]');
    const dump = JSON.stringify(
      ['image_builds', 'image_build_log'].map((table) =>
        db.prepare(`SELECT * FROM ${table}`).all(),
      ),
    );
    expect(dump).not.toContain('super-secret-value');
  });

  test('goes anonymous without a session, unless the build needs one', async () => {
    vi.mocked(openBuildSession).mockRejectedValue(new Error('no upgrade'));

    const anonymous = await build();
    expect(anonymous.status).toBe('succeeded');
    expect(builds[0].query).not.toHaveProperty('session');
    expect(logText(anonymous.id)).toContain(MESSAGES.anonymous);

    const needy = await build({ tag: 'me/b:1', secrets: [{ id: 's', value: 'value' }] });
    expect(needy).toMatchObject({ status: 'failed', error: MESSAGES.noSession });
  });

  test('offers a login only to the host that owns it', async () => {
    buildEvents = undefined;
    registries['custom.twin'] = component('twin', {
      configuration: { url: 'https://twin.test', password: 'p' },
    });
    registries['custom.twin2'] = component('twin2', {
      configuration: { url: 'https://twin.test', password: 'p' },
    });
    registries['custom.scoped'] = component('scoped', {
      configuration: { url: 'https://scoped.test/team', password: 'p' },
    });
    registries['custom.empty'] = component('empty', {
      configuration: { url: 'https://empty.test', password: 'p' },
      getAuthPull: async () => undefined,
    });
    const started = await manager.start(request(), 'a');
    await vi.waitFor(() => expect(builds).toHaveLength(1));
    const offer = (host: string) => services?.credentials(host);

    await expect(offer('reg.test')).resolves.toEqual({
      username: 'me',
      password: 'registry-pass',
    });
    await offer('reg.test');
    for (const host of [
      'reg.test:5000',
      'evil.test',
      'reg.test.evil.test',
      'twin.test',
      'scoped.test',
      'empty.test',
      'bad host',
    ]) {
      await expect(offer(host)).resolves.toBeUndefined();
    }
    respond(builds[0].stream, [output('leak registry-pass'), imageEvent]);
    await settle(started.id);

    const text = logText(started.id);
    expect(text.match(/Using the custom\.main login for reg\.test/g)).toHaveLength(1);
    expect(text).toContain('twin.test: more than one configured registry uses that host');
    expect(text).toContain('scoped.test: the configured registry is limited to a path');
    expect(text).toContain('malformed registry host');
    expect(text).toContain('leak [redacted]');
    expect(text).not.toContain('registry-pass');
  });

  test('records a failed step with a redacted error', async () => {
    buildEvents = [{ error: 'bad super-secret', errorDetail: { message: 'bad super-secret' } }];
    vi.mocked(dockerApi.removeImageName).mockClear();

    const record = await build({ buildArgs: { A: 'super-secret' } });

    expect(record).toMatchObject({ status: 'failed', error: 'bad [redacted]', imageId: null });
    expect(audits()).toEqual(['image-build error']);
    expect(dockerApi.tagImage).not.toHaveBeenCalled();
    await expect(manager.view(record.id)).resolves.toMatchObject({
      actions: {
        push: { allowed: false, reason: 'The build did not produce an image' },
        recreate: { allowed: false, reason: 'The build did not produce an image' },
      },
    });
  });

  test.each([
    ['no image ID', []],
    ['an image the host does not have', [{ id: 'moby.image.id', aux: { ID: OTHER } }]],
  ])('fails with %s', async (_name, events) => {
    buildEvents = events;
    vi.mocked(dockerApi.removeImageName).mockRejectedValue(new Error('no such image'));

    await expect(build()).resolves.toMatchObject({ status: 'failed', error: MESSAGES.noImage });
  });

  test('leaves a tag that moved during the build for the user to replace', async () => {
    buildEvents = undefined;
    const started = await manager.start(request(), 'a');
    await vi.waitFor(() => expect(builds).toHaveLength(1));
    images.set('me/app:1', OTHER);
    respond(builds[0].stream, [imageEvent]);

    const record = await settle(started.id);

    expect(record).toMatchObject({
      status: 'succeeded',
      tagState: 'conflict',
      tagCurrentImageId: OTHER,
    });
    expect(images.get('me/app:1')).toBe(OTHER);
    await expect(manager.view(record.id)).resolves.toMatchObject({
      actions: { tag: { allowed: true } },
    });
    await expect(manager.tag(record.id, null)).rejects.toMatchObject({
      code: 'image-tag-exists',
      details: { imageId: OTHER },
    });
    await manager.tag(record.id, OTHER);
    expect(images.get('me/app:1')).toBe(IMAGE);
    expect(store.getBuild(record.id)).toMatchObject({
      tagState: 'tagged',
      tagCurrentImageId: null,
    });
    await expect(manager.tag(record.id, null)).rejects.toMatchObject({ status: 409 });
  });

  test('cannot replace a tag once the image is gone', async () => {
    store.insertBuild({
      ...(await build()),
      id: 'gone',
      tagState: 'conflict',
      imageId: OTHER,
    });

    await expect(manager.tag('gone', null)).rejects.toMatchObject({
      code: 'image-build-image-missing',
    });
    await expect(manager.tag('nope', null)).rejects.toMatchObject({ status: 404 });
  });

  test('keeps a build whose own name cannot be removed', async () => {
    vi.mocked(dockerApi.removeImageName).mockRejectedValue(new Error('busy'));

    await expect(build()).resolves.toMatchObject({ status: 'succeeded' });
  });

  test('survives a store that stops taking writes', async () => {
    const spy = vi.spyOn(store, 'transitionBuild').mockImplementation(() => {
      throw new Error('read only');
    });

    const first = await manager.start(request(), 'a');
    await vi.waitFor(() => expect(manager.journal(first.id)).toBeUndefined());
    spy.mockRestore();

    await expect(build({ tag: 'me/b:1' })).resolves.toMatchObject({ status: 'succeeded' });
  });

  test('records an image Docker gives no size for', async () => {
    vi.mocked(dockerApi.inspectImage).mockImplementation(async (_docker, name) =>
      name === IMAGE ? { Id: IMAGE } : undefined,
    );

    await expect(build()).resolves.toMatchObject({ status: 'succeeded', imageSize: null });
  });

  test('gives the slot back when the outcome cannot be stored', async () => {
    const spy = vi.spyOn(store, 'enforceLogBudget').mockImplementation(() => {
      throw new Error('disk full');
    });

    const first = await manager.start(request(), 'a');
    await vi.waitFor(() => expect(manager.journal(first.id)).toBeUndefined());
    spy.mockRestore();

    await expect(build({ tag: 'me/b:1' })).resolves.toMatchObject({ status: 'succeeded' });
  });
});

describe('stopping', () => {
  async function running(overrides: Partial<BuildRequest> = {}) {
    buildEvents = undefined;
    const started = await manager.start(request(overrides), 'a');
    await vi.waitFor(() => expect(builds.length).toBeGreaterThan(0));
    return started;
  }

  test('cancels through the daemon and closes the request', async () => {
    const started = await running();

    manager.cancel(started.id);
    manager.cancel(started.id);
    const record = await settle(started.id);

    expect(record).toMatchObject({ status: 'cancelled', error: null });
    expect(dockerApi.cancelBuild).toHaveBeenCalledWith(
      expect.anything(),
      started.id,
      expect.any(AbortSignal),
    );
    expect(builds[0].stream.destroyed).toBe(true);
    expect(audits()).toEqual(['image-build-cancel info', 'image-build info']);
    expect(() => manager.cancel(started.id)).toThrow('Nothing is running');
    expect(() => manager.cancel('nope')).toThrow('Build not found');
  });

  test('holds the host when the daemon cannot confirm', async () => {
    vi.mocked(dockerApi.readDaemonId).mockResolvedValue('engine');
    vi.mocked(dockerApi.cancelBuild).mockRejectedValue(new Error('404'));
    const started = await running();

    manager.cancel(started.id);
    const record = await settle(started.id);

    expect(record).toMatchObject({ status: 'cancelled', error: MESSAGES.cancelUnconfirmed });
    await expect(manager.start(request(), 'a')).rejects.toMatchObject({
      code: 'image-build-busy',
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + CANCEL_HOLD_MS + 1);
    await expect(manager.start(request(), 'a')).resolves.toMatchObject({ status: 'queued' });
    vi.mocked(Date.now).mockRestore();
  });

  test('gives up waiting for a cancel that never answers', async () => {
    vi.mocked(dockerApi.cancelBuild).mockReturnValue(new Promise(() => undefined));
    const started = await running();
    vi.useFakeTimers();

    manager.cancel(started.id);
    await vi.advanceTimersByTimeAsync(CANCEL_CONFIRM_MS);
    vi.useRealTimers();

    await expect(settle(started.id)).resolves.toMatchObject({
      error: MESSAGES.cancelUnconfirmed,
    });
  });

  test('still drops the request when recording the cancel fails', async () => {
    const started = await running();
    vi.spyOn(store, 'transitionBuild').mockImplementationOnce(() => {
      throw new Error('locked');
    });

    manager.cancel(started.id);

    await expect(settle(started.id)).resolves.toMatchObject({ status: 'cancelled' });
  });

  test('stops before asking the daemon to build when cancelled while connecting', async () => {
    let open: (value: never) => void = () => undefined;
    vi.mocked(openBuildSession).mockReturnValue(
      new Promise((resolve) => {
        open = resolve;
      }),
    );
    const started = await manager.start(request(), 'a');

    manager.cancel(started.id);
    open({ id: 's', close: vi.fn() } as never);

    await expect(settle(started.id)).resolves.toMatchObject({ status: 'cancelled' });
    expect(builds).toHaveLength(0);
  });

  test('cannot cancel once the image is being named', async () => {
    let finish: () => void = () => undefined;
    vi.mocked(dockerApi.tagImage).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const started = await manager.start(request(), 'a');
    await vi.waitFor(() => expect(dockerApi.tagImage).toHaveBeenCalled());

    expect(() => manager.cancel(started.id)).toThrow('can no longer be cancelled');
    expect(() => manager.remove(started.id)).toThrow('The build is running');
    await expect(manager.view(started.id)).resolves.toMatchObject({
      actions: {
        cancel: { allowed: false },
        delete: { allowed: false },
        rebuild: { allowed: false, reason: 'The build is still running' },
      },
    });
    await expect(manager.rebuild(started.id, rebuildRequest(), 'a')).rejects.toMatchObject({
      status: 409,
    });
    finish();
    await settle(started.id);
  });

  test('lets a build that is being named finish past the time limit', async () => {
    settings.timeoutMinutes = 0.001;
    let finish: () => void = () => undefined;
    vi.mocked(dockerApi.tagImage).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const started = await manager.start(request(), 'a');
    await vi.waitFor(() => expect(dockerApi.tagImage).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 100));
    vi.mocked(dockerApi.inspectImage).mockResolvedValue({ Id: IMAGE });
    finish();

    await expect(settle(started.id)).resolves.toMatchObject({ status: 'succeeded' });
  });

  test('stops a build at the time limit', async () => {
    settings.timeoutMinutes = 0.001;
    const started = await running();

    await expect(settle(started.id)).resolves.toMatchObject({
      status: 'failed',
      error: 'Stopped after the 0.001 minute limit',
    });
  });

  test('interrupts running builds on shutdown', async () => {
    const started = await running();

    await shutdownImageBuilds();

    await expect(settle(started.id)).resolves.toMatchObject({
      status: 'interrupted',
      error: MESSAGES.interrupted,
    });
  });

  test('does not hold shutdown up for a daemon that hangs', async () => {
    vi.mocked(dockerApi.cancelBuild).mockReturnValue(new Promise(() => undefined));
    await running();
    vi.useFakeTimers();

    const done = manager.shutdown();
    await vi.advanceTimersByTimeAsync(CANCEL_CONFIRM_MS);
    vi.useRealTimers();

    await expect(done).resolves.toBeUndefined();
  });

  test('retries interrupted cleanup on the matching host and accepts a missing name', async () => {
    const record = await build();
    store.insertBuild({ ...record, id: 'retry', status: 'running', bases: [] });
    manager.recover();
    watchers['docker.two'] = { type: 'docker', name: 'two', dockerApi: {} };
    const remove = vi.mocked(dockerApi.removeImageName).mockClear();
    await manager.checkBases(watchers['docker.two']);
    expect(remove).not.toHaveBeenCalled();
    remove.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce({ statusCode: 404 });
    for (let i = 0; i < 3; i++) await manager.checkBases(watchers['docker.local']);
    expect(remove).toHaveBeenCalledTimes(2);
  });

  test('cleans the owned name of an interrupted build on the next host scan', async () => {
    const record = await build();
    store.insertBuild({ ...record, id: 'left', status: 'running', bases: [] });
    images.set('drydock-build:left', IMAGE);

    manager.recover();
    manager.recover();

    expect(store.getBuild('left')?.status).toBe('interrupted');
    await manager.checkBases(watchers['docker.local']);
    expect(images.has('drydock-build:left')).toBe(false);
    expect(images.get(record.tag)).toBe(IMAGE);

    store.clearCollectionForTesting();
    expect(() => manager.recover()).not.toThrow();
    store.createCollections(db);
  });
});

describe('pushing', () => {
  const push = (overrides: object = {}) => ({
    registryId: 'custom.main',
    repository: 'team/app',
    tag: '2',
    replaceImageId: null,
    ...overrides,
  });

  async function pushed(buildId: string, overrides: object = {}) {
    const started = await manager.push(buildId, push(overrides), 'admin');
    await vi.waitFor(() => expect(manager.journal(buildId)).toBeUndefined());
    return store.listPushes(buildId).find((entry) => entry.id === started.id);
  }

  test('keeps a build from being deleted during push preflight', async () => {
    const record = await build();
    const originalLogin = registries['custom.main'].getAuthPull!;
    const pause = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    registries['custom.main'].getAuthPull = async (input) => {
      asked.resolve();
      await pause.promise;
      return originalLogin(input);
    };
    const starting = manager.push(record.id, push(), 'admin');
    await asked.promise;
    try {
      expect(() => manager.remove(record.id)).toThrow('The build is running');
    } finally {
      pause.resolve();
    }
    await starting;
    await vi.waitFor(() => expect(manager.journal(record.id)).toBeUndefined());
    expect(store.listPushes(record.id)[0]?.status).toBe('succeeded');
  });

  test('pushes the built image under the registry host', async () => {
    const record = await build();

    const result = await pushed(record.id);

    expect(result).toMatchObject({
      status: 'succeeded',
      destination: 'reg.test/team/app:2',
      digest: PUSHED,
      actor: 'admin',
    });
    expect(pushes[0]).toMatchObject({
      repository: 'reg.test/team/app',
      tag: '2',
      login: { username: 'me', password: 'registry-pass', serveraddress: 'reg.test' },
    });
    expect(audits()).toEqual(['image-build success', 'image-push success']);
    expect(logText(record.id)).toContain('layer: Pushed');
    expect(manager.list(10, 0).data[0].lastPush).toMatchObject({ digest: PUSHED });
  });

  test('refuses what cannot be pushed', async () => {
    const record = await build();
    store.insertBuild({ ...record, id: 'failed', status: 'failed' });
    store.insertBuild({ ...record, id: 'gone', imageId: OTHER });
    registries['custom.anonymous'] = component('anonymous', { configuration: {} });
    registries['custom.nologin'] = component('nologin', {
      getAuthPull: async () => undefined,
    });

    await expect(manager.push('failed', push(), 'a')).rejects.toMatchObject({ status: 409 });
    await expect(manager.push('nope', push(), 'a')).rejects.toMatchObject({ status: 404 });
    await expect(
      manager.push(record.id, push({ registryId: 'custom.anonymous' }), 'a'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      manager.push(record.id, push({ repository: 'evil.test/app' }), 'a'),
    ).rejects.toMatchObject({ status: 400 });
    await expect(manager.push('gone', push(), 'a')).rejects.toMatchObject({
      code: 'image-build-image-missing',
    });
    await expect(
      manager.push(record.id, push({ registryId: 'custom.nologin' }), 'a'),
    ).rejects.toMatchObject({ status: 422 });
    images.set('reg.test/team/app:2', OTHER);
    await expect(manager.push(record.id, push(), 'a')).rejects.toMatchObject({
      code: 'image-tag-exists',
    });
    await expect(pushed(record.id, { replaceImageId: OTHER })).resolves.toMatchObject({
      status: 'succeeded',
    });
  });

  test('stops at twenty pushes of one build', async () => {
    const record = await build();
    for (let index = 0; index < 20; index += 1) {
      store.insertPush({
        id: `p${index}`,
        buildId: record.id,
        registryId: 'custom.main',
        destination: 'd',
        status: 'succeeded',
        digest: null,
        error: null,
        actor: 'a',
        startedAt: record.startedAt,
        finishedAt: null,
      });
    }

    await expect(manager.push(record.id, push(), 'a')).rejects.toMatchObject({ status: 409 });
    await expect(manager.view(record.id)).resolves.toMatchObject({
      actions: { push: { allowed: false, reason: 'This build has been pushed too often' } },
    });
  });

  test.each([
    ['the daemon refuses', [{ error: 'denied registry-pass' }], 'denied [redacted]'],
    ['no digest comes back', [{ status: 'Waiting' }], MESSAGES.noDigest],
  ])('fails when %s', async (_name, events, error) => {
    const record = await build();
    pushEvents = events;

    await expect(pushed(record.id)).resolves.toMatchObject({ status: 'failed', error });
    expect(audits().at(-1)).toBe('image-push error');
  });

  test('fails when the tag moves before, during or after tagging', async () => {
    const record = await build();
    const tag = vi.mocked(dockerApi.tagImage).getMockImplementation() as never;

    vi.mocked(dockerApi.tagImage).mockImplementationOnce(async () => {
      images.set('reg.test/team/app:2', OTHER);
    });
    await expect(pushed(record.id)).resolves.toMatchObject({ error: MESSAGES.tagMoved });
    expect(pushes).toHaveLength(0);

    images.delete('reg.test/team/app:2');
    vi.mocked(dockerApi.tagImage).mockImplementation(tag);
    pushEvents = undefined;
    const started = await manager.push(record.id, push(), 'a');
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    images.set('reg.test/team/app:2', OTHER);
    respond(pushes[0].stream, [{ aux: { Digest: PUSHED } }]);
    await vi.waitFor(() => expect(manager.journal(record.id)).toBeUndefined());
    expect(store.listPushes(record.id).find((entry) => entry.id === started.id)).toMatchObject({
      status: 'failed',
      error: MESSAGES.tagMoved,
    });
  });

  test('fails when the name is taken between the request and the push', async () => {
    const record = await build();
    const inspect = vi.mocked(dockerApi.inspectImage).getMockImplementation() as never;
    let calls = 0;
    vi.mocked(dockerApi.inspectImage).mockImplementation(async (docker, name) => {
      if (name === 'reg.test/team/app:2' && ++calls === 2) {
        images.set(name, OTHER);
      }
      return (inspect as typeof dockerApi.inspectImage)(docker, name);
    });

    await expect(pushed(record.id)).resolves.toMatchObject({
      status: 'failed',
      error: 'reg.test/team/app:2 changed before the push',
    });
  });

  test('can be cancelled, and says the registry may have it', async () => {
    const record = await build();
    pushEvents = undefined;
    await manager.push(record.id, push(), 'a');
    await vi.waitFor(() => expect(pushes).toHaveLength(1));

    manager.cancel(record.id);
    await vi.waitFor(() => expect(manager.journal(record.id)).toBeUndefined());

    expect(store.listPushes(record.id)[0]).toMatchObject({
      status: 'cancelled',
      error: 'Cancelled. The registry may or may not have the image',
    });
    expect(dockerApi.cancelBuild).not.toHaveBeenCalled();
    expect(store.getBuild(record.id)?.status).toBe('succeeded');
  });

  test('says so when the time limit stops a push', async () => {
    const record = await build();
    pushEvents = undefined;
    settings.timeoutMinutes = 0.001;

    await expect(pushed(record.id)).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringContaining('limit. The registry may or may not have the image'),
    });
  });
});

describe('rebuilding', () => {
  test('starts again from the stored source and links to the old build', async () => {
    const first = await build({ buildArgs: { A: 'one' }, rememberArgs: true });
    images.delete('me/app:1');

    const started = await manager.rebuild(first.id, rebuildRequest(), 'other');
    const second = await settle(started.id);

    expect(second).toMatchObject({
      status: 'succeeded',
      parentId: first.id,
      actor: 'other',
      pull: true,
      argValues: { A: 'one' },
      dockerfile: first.dockerfile,
    });
    expect(builds[1].query).toMatchObject({ buildargs: { A: 'one' }, pull: '1' });
  });

  test('asks again for everything it did not keep', async () => {
    const first = await build({
      source: gitSource,
      buildArgs: { A: 'one', B: 'two' },
      secrets: [{ id: 's', value: 'v' }],
      gitAuth: { username: 'u', password: 'p' },
    });
    const rebuild = (overrides: Partial<RebuildRequest>) =>
      manager.rebuild(first.id, rebuildRequest(overrides), 'a');
    const argValues = { A: '1', B: '2' };

    await expect(rebuild({ argValues: { C: 'x' } })).rejects.toMatchObject({ status: 400 });
    await expect(rebuild({ argValues: { A: '1' } })).rejects.toMatchObject({
      code: 'image-build-args-required',
      details: { names: ['B'] },
    });
    await expect(rebuild({ argValues })).rejects.toMatchObject({
      code: 'image-build-secrets-required',
      details: { names: ['s'] },
    });
    const secrets = [{ id: 's', value: 'v' }];
    await expect(rebuild({ argValues, secrets })).rejects.toMatchObject({
      code: 'image-build-git-auth-required',
    });
    images.delete('me/app:1');
    const started = await rebuild({
      argValues,
      secrets,
      gitAuth: { username: 'u', password: 'p' },
    });
    await expect(settle(started.id)).resolves.toMatchObject({
      gitUrl: 'https://git.test/me/app.git',
      parentId: first.id,
    });
  });

  test('takes no Git login for an inline source', async () => {
    const first = await build();

    await expect(
      manager.rebuild(first.id, rebuildRequest({ gitAuth: { username: 'u', password: 'p' } }), 'a'),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('history', () => {
  test('removes only the record', async () => {
    const record = await build();

    manager.remove(record.id);

    expect(store.getBuild(record.id)).toBeUndefined();
    expect(images.get('me/app:1')).toBe(IMAGE);
    expect(() => manager.remove(record.id)).toThrow('Build not found');
  });

  test('includes what has not been written yet', async () => {
    buildEvents = undefined;
    const started = await manager.start(request(), 'a');
    await vi.waitFor(() => expect(builds).toHaveLength(1));

    expect(manager.log(started.id).data.length).toBeGreaterThan(0);
    expect(logText(started.id)).toContain('Building me/app:1');
    const view = await manager.view(started.id);
    expect(view.cursor).toBe(manager.journal(started.id)?.cursor);
    expect(view.actions.cancel.allowed).toBe(true);
  });

  test('heads each step in the plain log', async () => {
    const record = await build();
    store.appendEvents(
      record.id,
      [
        { seq: 100, at: '', kind: 'log', step: 'gone', stream: 'stdout', text: 'x', data: null },
        { seq: 101, at: '', kind: 'log', step: null, stream: 'system', text: 'y', data: null },
      ],
      [],
      101,
    );

    expect(logText(record.id)).toContain('==> gone\nx\ny\n');
  });

  test('explains what a build on a changed host cannot do', async () => {
    const inline = await build();
    const git = await build({ source: gitSource, tag: 'me/git:1' });
    const secret = await build({ tag: 'me/s:1', secrets: [{ id: 's', value: 'v' }] });
    registries = {};
    await expect(manager.view(inline.id)).resolves.toMatchObject({
      actions: { push: { reason: 'No configured registry has a login' } },
    });
    vi.mocked(dockerApi.pingBuilder).mockResolvedValue('classic');
    await expect(manager.view(git.id)).resolves.toMatchObject({
      actions: { rebuild: { reason: 'Git sources need BuildKit' } },
    });
    await expect(manager.view(secret.id)).resolves.toMatchObject({
      actions: { rebuild: { reason: 'Build secrets need BuildKit' } },
    });
    images.clear();
    await expect(manager.view(inline.id)).resolves.toMatchObject({
      actions: { push: { reason: 'The built image is no longer on the host' } },
    });
    vi.mocked(dockerApi.inspectImage).mockRejectedValue(new Error('down'));
    await expect(manager.view(inline.id)).resolves.toMatchObject({
      actions: { push: { allowed: false } },
    });
    watchers['docker.local'].agent = 'edge';
    await expect(manager.view(git.id)).resolves.toMatchObject({
      actions: { rebuild: { reason: 'Image builds are not available on agent hosts' } },
    });
    watchers = {};
    await expect(manager.view(inline.id)).resolves.toMatchObject({
      actions: {
        push: { reason: 'The host is not configured' },
        rebuild: { reason: 'The host is not configured' },
      },
    });
    await expect(manager.view(git.id)).resolves.toMatchObject({
      actions: { rebuild: { reason: 'The host is not configured' } },
    });
    await expect(manager.view(secret.id)).resolves.toMatchObject({
      actions: { rebuild: { reason: 'The host is not configured' } },
    });
    settings.enabled = false;
    await expect(manager.view(inline.id)).resolves.toMatchObject({
      actions: { delete: { allowed: false, reason: MESSAGES.disabled } },
    });
  });
});

describe('base checks', () => {
  beforeEach(() => {
    registries = { 'custom.hub': component('hub', { type: 'hub', configuration: {} }) };
    watchers['docker.local'].dockerApi.version.mockResolvedValue({ Arch: 'arm64', Os: 'linux' });
    images.set('docker.io/library/alpine:3', OTHER);
    buildEvents = [{ stream: 'Step 1/1 : FROM alpine:3\n' }, { aux: { ID: IMAGE } }];
    vi.mocked(dockerApi.pingBuilder).mockResolvedValue('classic');
  });

  test('flags the newest build of each tag after the host is scanned', async () => {
    const older = await build();
    images.delete('me/app:1');
    const newer = await build();
    const bare = await build({
      tag: 'me/bare:1',
      source: {
        type: 'dockerfile',
        dockerfile: 'FROM scratch',
        files: [],
      },
    });
    const ensureRemoteAuthHeaders = vi.fn();
    watchers['docker.local'].ensureRemoteAuthHeaders = ensureRemoteAuthHeaders;

    await manager.checkBases(watchers['docker.local']);

    expect(store.getBuild(newer.id)?.bases[0]).toMatchObject({
      current: OTHER,
      changed: true,
      checkedAt: expect.any(String),
    });
    expect(store.getBuild(older.id)?.bases[0].checkedAt).toBeNull();
    expect(store.getBuild(bare.id)?.bases).toEqual([]);
    expect(ensureRemoteAuthHeaders).toHaveBeenCalled();
    expect(manager.list(10, 0).data.find((entry) => entry.id === newer.id)?.baseChanged).toBe(true);
  });

  test('does nothing without builds, for unknown watchers or while off', async () => {
    const watcher = watchers['docker.local'];

    await manager.checkBases(watcher);
    await manager.checkBases({});
    settings.enabled = false;
    await manager.checkBases(watcher);

    expect(watcher.dockerApi.version).not.toHaveBeenCalled();
  });

  test('skips a host that has become an agent, and survives a failing one', async () => {
    await build();
    const watcher = watchers['docker.local'];
    watcher.agent = 'edge';

    await manager.checkBases(watcher);
    expect(watcher.dockerApi.version).not.toHaveBeenCalled();

    delete watcher.agent;
    watcher.dockerApi.version.mockRejectedValue(new Error('down'));
    await expect(manager.checkBases(watcher)).resolves.toBeUndefined();
  });
});
