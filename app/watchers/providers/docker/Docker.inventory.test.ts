import type Dockerode from 'dockerode';
import type { Request, Response } from 'express';
import * as agentEvent from '../../../agent/api/event.js';
import * as sse from '../../../api/sse.js';
import * as event from '../../../event/index.js';
import * as registry from '../../../registry/index.js';
import * as store from '../../../store/container.js';
import type { Database } from '../../../store/db/driver.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import {
  _resetControllerLocalContainerIdsForTests,
  findControllerLocalWatcherClaimingContainerId,
} from '../../controller-local-container-ids.js';
import Docker from './Docker.js';

vi.mock('../../../log');

let db: Database;
let docker: Docker;
let list: ReturnType<typeof vi.fn>;
let inspect: ReturnType<typeof vi.fn>;
let imageInspect: ReturnType<typeof vi.fn>;
let getImage: ReturnType<typeof vi.fn>;
let unsubscribe: Array<() => void>;

function summary(id = 'new', name = 'service') {
  return { Id: id, Image: 'nginx:1.0.0', Names: [`/${name}`], State: 'running', Labels: {} };
}

function inspection(id = 'new', name = 'service', status = 'running') {
  return {
    Id: id,
    Name: `/${name}`,
    Config: { Image: 'nginx:1.0.0', Labels: {}, Env: ['PASSWORD=secret', 'PUBLIC=value'] },
    State: { Status: status, Health: { Status: 'healthy' } },
  };
}

function seed(id = 'known', overrides = {}) {
  return store.insertContainer(
    createContainerFixture({ id, name: 'service', watcher: 'local', ...overrides }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  store._resetContainerStoreStateForTests();
  _resetControllerLocalContainerIdsForTests();
  db = createMigratedMemoryDatabase();
  store.createCollections(db);
  docker = new Docker();
  docker.name = 'local';
  docker.type = 'docker';
  docker.configuration = {
    watchbydefault: true,
    discoverysettlems: 30_000,
  } as typeof docker.configuration;
  list = vi.fn().mockResolvedValue([summary()]);
  inspect = vi.fn().mockImplementation(async (id: string) => inspection(id));
  imageInspect = vi.fn().mockResolvedValue({
    Id: 'image-new',
    RepoTags: ['nginx:1.0.0'],
    RepoDigests: ['nginx@sha256:abc'],
    Architecture: 'amd64',
    Os: 'linux',
  });
  getImage = vi.fn(() => ({ inspect: imageInspect }));
  docker.dockerApi = {
    listContainers: list,
    getContainer: (id: string) => ({ inspect: () => inspect(id) }),
    getImage,
  } as unknown as Dockerode;
  vi.spyOn(docker, 'ensureRemoteAuthHeaders').mockResolvedValue(undefined);
  vi.spyOn(registry, 'getState').mockReturnValue({ registry: {}, watcher: {} } as ReturnType<
    typeof registry.getState
  >);
  unsubscribe = [];
});

afterEach(() => {
  sse._resetInitializationStateForTests();
  agentEvent._resetAgentEventStateForTests();
  for (const stop of unsubscribe) stop();
  event.clearAllListenersForTests();
  db.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('a new Compose service using the same Docker name clears the old discovery topic', async () => {
  seed('old', {
    labels: { 'com.docker.compose.project': 'previous', 'com.docker.compose.service': 'web' },
  });
  inspect.mockImplementation(async (id) => {
    if (id === 'old') throw Object.assign(new Error('not found'), { statusCode: 404 });
    return inspection(id);
  });
  const removed = vi.fn();
  unsubscribe.push(event.registerContainerRemoved(removed));
  expect((await docker.refreshInventory()).removedIds).toEqual(['old']);
  expect(removed.mock.calls[0][0].replacementExpected).not.toBe(true);
  expect(store.getContainerRaw('new')?.name).toBe('service');
});

test('forwards inventory recreation and updates separately from ordinary scan lifecycle', async () => {
  seed('old', { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
  const write = vi.fn(() => true);
  agentEvent.initEvents();
  agentEvent.subscribeEvents(
    { ip: '127.0.0.1', on: vi.fn() } as unknown as Request,
    { writeHead: vi.fn(), write } as unknown as Response,
  );
  write.mockClear();
  const reports = vi.spyOn(event, 'emitContainerReports');
  const report = vi.spyOn(event, 'emitContainerReport');
  inspect.mockImplementation(async (id) => {
    if (id === 'old') throw Object.assign(new Error('not found'), { statusCode: 404 });
    return inspection(id);
  });
  await docker.refreshInventory();
  inspect.mockImplementation(async () => {
    store.updateContainerFields('new', { result: { tag: '2.0.0' } });
    return inspection('new', 'service', 'exited');
  });
  await docker.refreshInventory();
  const frames = write.mock.calls.map(([frame]) => JSON.parse(String(frame).slice(6).trim()));
  expect(frames.map((frame) => frame.type)).toEqual([
    'dd:inventory-removed',
    'dd:inventory-added',
    'dd:container-updated',
    'dd:inventory-updated',
  ]);
  const firstContext = frames[0].data.context;
  expect(firstContext).toEqual({
    origin: 'inventory',
    operationId: expect.any(String),
    source: { type: 'docker', name: 'local' },
  });
  expect(frames[1].data.context).toEqual(firstContext);
  expect(frames[3].data.context.operationId).not.toBe(firstContext.operationId);
  expect(frames[0].data.container).toEqual({ id: 'old', replacementExpected: true });
  expect(frames[1].data.container.id).toBe('new');
  expect(frames[1].data.container.details.env).toEqual([
    { key: 'PASSWORD', value: '[REDACTED]', sensitive: true },
    { key: 'PUBLIC', value: 'value' },
  ]);
  expect(frames[2].data.context).toBeUndefined();
  expect(store.getContainer('new')).toMatchObject({
    status: 'exited',
    result: { tag: '2.0.0' },
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(report).not.toHaveBeenCalled();
  expect(reports).not.toHaveBeenCalled();
});

test('marks a genuine local removal as nonreplacement in lifecycle and native SSE only', async () => {
  seed('old', { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
  list.mockResolvedValue([]);
  inspect.mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 }));
  const removed = vi.fn();
  unsubscribe.push(event.registerContainerRemoved(removed));
  const write = vi.fn(() => true);
  agentEvent.initEvents();
  agentEvent.subscribeEvents(
    { ip: '127.0.0.1', on: vi.fn() } as unknown as Request,
    { writeHead: vi.fn(), write } as unknown as Response,
  );
  write.mockClear();
  expect((await docker.refreshInventory()).removedIds).toEqual(['old']);
  expect(removed.mock.calls[0][0].replacementExpected).toBe(false);
  const frame = JSON.parse(String(write.mock.calls[0][0]).slice(6));
  expect(frame.data.container).toEqual({ id: 'old', replacementExpected: false });
  seed('new');
  expect(store.getContainerRaw('new')?.updatePolicyOverrides?.snoozeUntil).toBeUndefined();
  write.mockClear();
  store.deleteContainer('new', { replacementExpected: true });
  expect(JSON.parse(String(write.mock.calls[0][0]).slice(6))).toEqual({
    type: 'dd:container-removed',
    data: { id: 'new' },
  });
});

test('correlates an explicit operation id across inventory result and lifecycle events', async () => {
  const added = vi.fn();
  unsubscribe.push(event.registerContainerAdded(added));
  const operationId = '108ee88c-aa47-4af8-8352-9a3438b23e15';
  const result = await docker.refreshInventory({ operationId });
  expect(result.context).toEqual({
    origin: 'inventory',
    operationId,
    source: { type: 'docker', name: 'local' },
  });
  expect(added.mock.calls[0][1]).toEqual(result.context);
});

test.each(['abort', 'replacement'])(
  'rejects inventory persistence after request %s without scheduling a watch',
  async (reason) => {
    const cancellation = new AbortController();
    let isCurrent = true;
    inspect.mockImplementation(async () => {
      if (reason === 'abort') cancellation.abort();
      else isCurrent = false;
      return inspection();
    });
    const result = await docker.refreshInventory({
      signal: cancellation.signal,
      isCurrent: () => isCurrent,
    });
    expect(result.authoritative).toBe(false);
    expect(result.errors).toContainEqual({
      phase: 'stale',
      message: 'Watcher changed while refreshing inventory',
    });
    expect(store.getContainer('new')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(store.getContainer('new')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  },
);

test('does not attach inventory provenance to a reentrant ordinary store mutation', async () => {
  docker.agent = 'edge';
  const added = vi.fn();
  unsubscribe.push(
    event.registerContainerAdded((container) => {
      if (container.id === 'new') seed('scan', { agent: 'edge', name: 'scan' });
    }),
    event.registerContainerAdded(added),
  );
  await docker.refreshInventory();
  expect(added).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: 'scan' }));
  expect(added).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ id: 'new' }),
    expect.objectContaining({ source: { type: 'docker', name: 'local', agent: 'edge' } }),
  );
  expect(store.getContainerRaw('new')).not.toHaveProperty('context');
  expect(store.getContainerRaw('new')).not.toHaveProperty('operationId');
});

test('carries provenance when runtime inspection hides a rollback container', async () => {
  seed();
  list.mockResolvedValue([summary('known')]);
  inspect.mockResolvedValue(inspection('known', 'other-old-1770000000000'));
  const removed = vi.fn();
  unsubscribe.push(event.registerContainerRemoved(removed));
  await docker.refreshInventory();
  expect(removed).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'known' }),
    expect.objectContaining({ origin: 'inventory' }),
  );
});

test('persists immediate discovery without registry checks, reports, full watches, or settle timers', async () => {
  const watch = vi.spyOn(docker, 'watch');
  const getContainers = vi.spyOn(docker, 'getContainers');
  const findNewVersion = vi.spyOn(docker, 'findNewVersion');
  const report = vi.spyOn(event, 'emitContainerReport');
  const reports = vi.spyOn(event, 'emitContainerReports');
  const snapshot = vi.spyOn(event, 'emitWatcherSnapshot');
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(true);
  expect(result.errors).toEqual([]);
  expect(result.containers.map((container) => container.id)).toEqual(['new']);
  expect(store.getContainer('new')).toMatchObject({
    name: 'service',
    status: 'running',
    image: { tag: { value: '1.0.0' } },
  });
  await vi.advanceTimersByTimeAsync(120_000);
  for (const call of [watch, getContainers, findNewVersion, report, reports, snapshot])
    expect(call).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test('returns degraded last-known inventory when enumeration fails', async () => {
  seed();
  list.mockRejectedValue(new Error('socket unavailable'));
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(false);
  expect(result.errors).toEqual([{ phase: 'enumerate', message: 'socket unavailable' }]);
  expect(result.containers.map((container) => container.id)).toEqual(['known']);
  expect(result.removedIds).toEqual([]);
});

test.each([403, 500, undefined])(
  'preserves omitted records on non-404 inspection failure (%s)',
  async (statusCode) => {
    const before = seed();
    list.mockResolvedValue([]);
    inspect.mockRejectedValue(Object.assign(new Error('inspect unavailable'), { statusCode }));
    const result = await docker.refreshInventory();
    expect(result.authoritative).toBe(false);
    expect(result.errors).toEqual([
      { phase: 'inspect', id: 'known', message: 'inspect unavailable' },
    ]);
    expect(store.getContainer('known')).toEqual(before);
    expect(result.removedIds).toEqual([]);
  },
);

test('preserves a listed record when inspection fails and continues independent discoveries', async () => {
  const before = seed();
  list.mockResolvedValue([summary('known'), summary('new', 'other')]);
  inspect.mockImplementation(async (id) => {
    if (id === 'known') throw new Error('timed out');
    return inspection(id, 'other');
  });
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(false);
  expect(store.getContainer('known')).toEqual(before);
  expect(store.getContainer('new')?.name).toBe('other');
});

test('removes only confirmed missing source-owned records and preserves unrelated agents/watchers', async () => {
  seed();
  seed('remote', { agent: 'edge' });
  seed('other', { watcher: 'elsewhere' });
  list.mockResolvedValue([]);
  inspect.mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 }));
  const result = await docker.refreshInventory();
  expect(result).toMatchObject({
    authoritative: true,
    containers: [],
    removedIds: ['known'],
    errors: [],
  });
  expect(store.getContainer('remote')).toBeDefined();
  expect(store.getContainer('other')).toBeDefined();
  expect(inspect).toHaveBeenCalledExactlyOnceWith('known');
});

test('preserves stopped watched containers omitted by the default Docker list', async () => {
  seed();
  list.mockResolvedValue([]);
  inspect.mockResolvedValue(inspection('known', 'service', 'exited'));
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(true);
  expect(store.getContainer('known')?.status).toBe('exited');
});

test('merges runtime fields into the latest row without replacing concurrent scan results or policies', async () => {
  seed();
  list.mockResolvedValue([summary('known')]);
  inspect.mockImplementation(async () => {
    store.updateContainerFields('known', {
      result: { tag: '3.0.0' },
      error: { message: 'registry offline' },
      updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
    });
    return inspection('known', 'service', 'exited');
  });
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(true);
  expect(store.getContainer('known')).toMatchObject({
    status: 'exited',
    result: { tag: '3.0.0' },
    error: { message: 'registry offline' },
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  });
  expect(imageInspect).not.toHaveBeenCalled();
});

test('rejects foreign stored identities rather than overwriting them', async () => {
  const before = seed('new', { agent: 'edge' });
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(false);
  expect(result.errors).toEqual([
    { phase: 'ownership', id: 'new', message: 'Container belongs to another Docker source' },
  ]);
  expect(store.getContainer('new')).toEqual(before);
  expect(inspect).not.toHaveBeenCalled();
});

test('does not overwrite a foreign record that appears while Docker inspection is in flight', async () => {
  inspect.mockImplementation(async () => {
    seed('new', { agent: 'edge' });
    return inspection();
  });
  const result = await docker.refreshInventory();
  expect(result.errors).toEqual([
    {
      phase: 'ownership',
      id: 'new',
      message: 'Container identity changed while refreshing inventory',
    },
  ]);
  expect(store.getContainer('new')).toMatchObject({ agent: 'edge', status: 'unknown' });
});

test.each(['deregister', 'source', 'newer', 'scan', 'client'] as const)(
  'checks generation and watcher identity before any store mutation (%s)',
  async (change) => {
    const insert = vi.spyOn(store, 'insertContainer');
    const update = vi.spyOn(store, 'updateContainerFields');
    const remove = vi.spyOn(store, 'deleteContainer');
    inspect.mockImplementationOnce(async () => {
      if (change === 'deregister')
        Object.assign(docker, { scanGeneration: 1, isWatcherDeregistered: true });
      if (change === 'source') docker.configuration.socket = '/different.sock';
      if (change === 'newer') Object.assign(docker, { controllerLocalEnumerationGeneration: 2 });
      if (change === 'scan') Object.assign(docker, { scanGeneration: 1 });
      if (change === 'client') docker.dockerApi = { ...docker.dockerApi } as Dockerode;
      return inspection();
    });
    const result = await docker.refreshInventory();
    expect(result.authoritative).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ phase: 'stale' }));
    for (const call of [insert, update, remove]) expect(call).not.toHaveBeenCalled();
  },
);

test('does not resurrect a record removed while Docker inspection is in flight', async () => {
  seed();
  list.mockResolvedValue([summary('known')]);
  inspect.mockImplementation(async () => {
    store.deleteContainer('known');
    return inspection('known');
  });
  const result = await docker.refreshInventory();
  expect(store.getContainer('known')).toBeUndefined();
  expect(result.authoritative).toBe(false);
  expect(result.errors).toEqual([
    {
      phase: 'ownership',
      id: 'known',
      message: 'Container identity changed while refreshing inventory',
    },
  ]);
});

test('carries retained policy into a confirmed recreation and emits real-store lifecycle events', async () => {
  seed('old', { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
  const added = vi.fn();
  const removed = vi.fn();
  const updated = vi.fn();
  sse.init();
  const broadcast = vi.spyOn(sse._sseEventBuffer, 'push');
  unsubscribe.push(
    event.registerContainerAdded(added),
    event.registerContainerRemoved(removed),
    event.registerContainerUpdated(updated),
  );
  inspect.mockImplementation(async (id) => {
    if (id === 'old') throw Object.assign(new Error('not found'), { statusCode: 404 });
    return inspection(id);
  });
  const result = await docker.refreshInventory();
  expect(result.removedIds).toEqual(['old']);
  expect(store.getContainer('new')).toMatchObject({
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  });
  expect(removed).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'old' }),
    expect.objectContaining({ origin: 'inventory' }),
  );
  expect(added.mock.calls[0][0]).toMatchObject({
    id: 'new',
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'PASSWORD', value: '[REDACTED]', sensitive: true },
        { key: 'PUBLIC', value: 'value' },
      ],
    },
  });
  inspect.mockResolvedValue(inspection('new', 'service', 'exited'));
  await docker.refreshInventory();
  expect(updated).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'new', status: 'exited' }),
    expect.objectContaining({ origin: 'inventory' }),
  );
  expect(broadcast.mock.calls.map((call) => call[1])).toEqual([
    'dd:container-removed',
    'dd:container-added',
    'dd:container-updated',
  ]);
});

test('retains existing independent timers without adding settlement work', async () => {
  const independent = vi.fn();
  setTimeout(independent, 40_000);
  await docker.refreshInventory();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(independent).toHaveBeenCalledOnce();
});

test('does not discover a transient recreated alias next to its replacement', async () => {
  list.mockResolvedValue([summary('abcdef123456789', 'abcdef123456_service'), summary('new')]);
  inspect.mockImplementation(async (id) =>
    inspection(id, id === 'new' ? 'service' : 'abcdef123456_service'),
  );
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(true);
  expect(result.containers.map((container) => container.id)).toEqual(['new']);
});

test('reports a per-target read failure without discarding independent successful observations', async () => {
  list.mockResolvedValue([summary('bad'), summary('new')]);
  const realRead = store.getContainerRaw;
  vi.spyOn(store, 'getContainerRaw').mockImplementation((id) => {
    if (id === 'bad') throw new Error('row unreadable');
    return realRead(id);
  });
  const result = await docker.refreshInventory();
  expect(result.errors).toContainEqual({ phase: 'store', id: 'bad', message: 'row unreadable' });
  expect(store.getContainer('new')).toBeDefined();
});

test.each([undefined, [{ Id: '', Image: 'nginx' }], [{ Image: 'nginx' }], [null]])(
  'returns a degraded result for malformed Docker listings (%s)',
  async (response) => {
    seed();
    list.mockResolvedValue(response);
    const result = await docker.refreshInventory();
    expect(result.authoritative).toBe(false);
    expect(result.errors).toEqual([
      { phase: 'enumerate', message: 'Docker returned an invalid container listing' },
    ]);
    expect(inspect).not.toHaveBeenCalled();
    expect(store.getContainer('known')).toBeDefined();
  },
);

test.each([
  ['mismatched id', inspection('wrong')],
  ['missing status', { ...inspection(), State: {} }],
  ['missing state', { ...inspection(), State: undefined }],
])('rejects incomplete or mismatched inspection identity (%s)', async (_failure, response) => {
  inspect.mockResolvedValue(response);
  const result = await docker.refreshInventory();
  expect(result.errors[0]).toEqual({
    phase: 'inspect',
    id: 'new',
    message: 'Docker inspection identity or state is invalid',
  });
  expect(store.getContainer('new')).toBeUndefined();
});

test.each(['rejected', 'missing'])(
  'treats missing effective Swarm labels as degraded (%s)',
  async (mode) => {
    seed('new');
    inspect.mockResolvedValue({
      ...inspection(),
      Config: { Labels: { 'com.docker.swarm.service.id': 'svc' } },
    });
    if (mode === 'rejected')
      docker.dockerApi.getService = vi
        .fn()
        .mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('service denied')) });
    const result = await docker.refreshInventory();
    expect(result.authoritative).toBe(false);
    expect(result.errors[0]).toMatchObject({ phase: 'labels', id: 'new' });
    expect(store.getContainer('new')?.status).toBe('unknown');
  },
);

test('removes explicit watch exclusions and does not discover unwatched containers', async () => {
  seed('known');
  list.mockResolvedValue([summary('known'), summary('new')]);
  inspect.mockImplementation(async (id) => ({
    ...inspection(id),
    Config: { Labels: { 'dd.watch': 'false' } },
  }));
  const result = await docker.refreshInventory();
  expect(result).toMatchObject({
    containers: [],
    removedIds: ['known'],
    errors: [],
    authoritative: true,
  });
  expect(imageInspect).not.toHaveBeenCalled();
});

test('applies the watcher container filters to inventory refresh', async () => {
  seed('known');
  docker.configuration = {
    ...docker.configuration,
    containers: { exclude: '^service$' },
  } as typeof docker.configuration;
  list.mockResolvedValue([summary('known'), summary('new')]);
  const result = await docker.refreshInventory();
  expect(result).toMatchObject({ containers: [], removedIds: ['known'], errors: [] });
  expect(imageInspect).not.toHaveBeenCalled();
});

test('refreshes effective Swarm labels without overwriting operator policy overrides', async () => {
  seed('new', { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
  inspect.mockResolvedValue({
    ...inspection(),
    Config: { Labels: { 'com.docker.swarm.service.id': 'svc', 'dd.display.name': 'override' } },
  });
  docker.dockerApi.getService = vi.fn().mockReturnValue({
    inspect: vi.fn().mockResolvedValue({
      Spec: {
        Labels: { 'dd.display.name': 'service' },
        TaskTemplate: { ContainerSpec: { Labels: { 'dd.tag.include': '^1' } } },
      },
    }),
  });
  await docker.refreshInventory();
  expect(store.getContainer('new')).toMatchObject({
    displayName: 'override',
    includeTags: '^1',
    updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
  });
});

test('reports new image inspection failure and retains the last-known source inventory', async () => {
  seed();
  imageInspect.mockRejectedValue(new Error('image unavailable'));
  const result = await docker.refreshInventory();
  expect(result.errors).toContainEqual({ phase: 'image', id: 'new', message: 'image unavailable' });
  expect(store.getContainer('known')).toBeDefined();
});

test('inspects a new container image by its ImageID when the summary carries one', async () => {
  list.mockResolvedValue([{ ...summary(), ImageID: 'sha256:running-image-id' }]);
  await docker.refreshInventory();
  expect(getImage).toHaveBeenCalledWith('sha256:running-image-id');
  expect(getImage).not.toHaveBeenCalledWith('nginx:1.0.0');
});

test('inspects a new container image by its Image name when the summary has no ImageID', async () => {
  await docker.refreshInventory();
  expect(getImage).toHaveBeenCalledWith('nginx:1.0.0');
});

test('skips Podman infrastructure rows without an image', async () => {
  list.mockResolvedValue([{ ...summary(), Image: '' }]);
  const result = await docker.refreshInventory();
  expect(result).toMatchObject({ containers: [], errors: [], authoritative: true });
  expect(inspect).not.toHaveBeenCalled();
});

test('uses watchall and keeps agent-owned discovery scoped to its source', async () => {
  docker.configuration.watchall = true;
  docker.agent = 'edge';
  await docker.refreshInventory();
  expect(list).toHaveBeenCalledExactlyOnceWith({ all: true });
  expect(store.getContainer('new')?.agent).toBe('edge');
});

test('returns a store diagnostic when the initial snapshot cannot be read', async () => {
  vi.spyOn(store, 'getContainersRaw').mockImplementation(() => {
    throw new Error('store unavailable');
  });
  const result = await docker.refreshInventory();
  expect(result).toEqual({
    context: {
      origin: 'inventory',
      operationId: expect.any(String),
      source: { type: 'docker', name: 'local' },
    },
    containers: [],
    removedIds: [],
    errors: [{ phase: 'store', message: 'store unavailable' }],
    authoritative: false,
  });
  expect(list).not.toHaveBeenCalled();
});

test('continues after a write failure and reports only confirmed persistence', async () => {
  list.mockResolvedValue([summary('bad'), summary('new')]);
  const realInsert = store.insertContainer;
  vi.spyOn(store, 'insertContainer').mockImplementation((container) => {
    if (container.id === 'bad') throw new Error('write unavailable');
    return realInsert(container);
  });
  const result = await docker.refreshInventory();
  expect(result.errors).toContainEqual({
    phase: 'persist',
    id: 'bad',
    message: 'write unavailable',
  });
  expect(result.containers.map((container) => container.id)).toEqual(['new']);
});

test('stops remaining writes when a lifecycle listener invalidates the watcher', async () => {
  list.mockResolvedValue([summary('first'), summary('second')]);
  unsubscribe.push(
    event.registerContainerAdded(() => {
      docker.name = 'changed';
    }),
  );
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(false);
  expect(store.getContainer('first')).toBeDefined();
  expect(store.getContainer('second')).toBeUndefined();
  expect(result.containers.map((container) => container.id)).toEqual(['first']);
});

test('refuses to start on a deregistered watcher', async () => {
  Object.assign(docker, { isWatcherDeregistered: true });
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(false);
  expect(list).not.toHaveBeenCalled();
});

test('a newer refresh wins over an older listing without pruning its discoveries', async () => {
  let resolveFirst!: (value: ReturnType<typeof summary>[]) => void;
  list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
  );
  const first = docker.refreshInventory();
  await Promise.resolve();
  await docker.refreshInventory();
  resolveFirst([]);
  const stale = await first;
  expect(stale.authoritative).toBe(false);
  expect(stale.containers.map((container) => container.id)).toEqual(['new']);
  expect(store.getContainer('new')).toBeDefined();
});

test('returns a store error if the final persisted snapshot cannot be read', async () => {
  const realRead = store.getContainersRaw;
  let reads = 0;
  vi.spyOn(store, 'getContainersRaw').mockImplementation(() => {
    reads += 1;
    if (reads > 1) throw new Error('final read unavailable');
    return realRead();
  });
  const result = await docker.refreshInventory();
  expect(result.errors).toContainEqual({ phase: 'store', message: 'final read unavailable' });
  expect(result.authoritative).toBe(false);
  expect(store.getContainer('new')).toBeDefined();
});

test.each([
  [['/listed'], 'listed'],
  [[], 'new'],
  [undefined, 'new'],
])('falls back to the listed name or id when inspect has no name (%s)', async (names, expected) => {
  list.mockResolvedValue([{ ...summary(), Names: names }]);
  inspect.mockResolvedValue({ ...inspection(), Name: undefined });
  await docker.refreshInventory();
  expect(store.getContainer('new')?.name).toBe(expected);
});

test('does not require an image reference to refresh a known stopped container', async () => {
  seed();
  list.mockResolvedValue([]);
  inspect.mockResolvedValue({
    ...inspection('known', 'service', 'exited'),
    Config: undefined,
    Name: undefined,
  });
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(true);
  expect(store.getContainer('known')?.status).toBe('exited');
});

test('reports unresolvable new image references without persisting a partial record', async () => {
  vi.spyOn(
    docker as unknown as { resolveImageName: () => undefined },
    'resolveImageName',
  ).mockReturnValue(undefined);
  const result = await docker.refreshInventory();
  expect(result.errors).toContainEqual({
    phase: 'image',
    id: 'new',
    message: 'Unable to resolve the local image reference',
  });
  expect(store.getContainer('new')).toBeUndefined();
});

test.each(['agent', 'name', 'image'])(
  'preserves a row whose identity changed during observation (%s)',
  async (field) => {
    seed('new');
    inspect.mockImplementation(async () => {
      const current = store.getContainerRaw('new')!;
      store.updateContainerFields(
        'new',
        field === 'image'
          ? { image: { ...current.image, id: 'replacement-image' } }
          : { [field]: 'changed' },
      );
      return inspection();
    });
    const result = await docker.refreshInventory();
    expect(result.authoritative).toBe(false);
    expect(result.errors[0]).toMatchObject({ phase: 'ownership', id: 'new' });
    expect(store.getContainer('new')?.status).toBe('unknown');
  },
);

test('merges into a same-source record first persisted by a concurrent full scan', async () => {
  inspect.mockImplementation(async () => {
    seed('new', { result: { tag: '2.0.0' } });
    return inspection();
  });
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(true);
  expect(store.getContainer('new')).toMatchObject({ status: 'running', result: { tag: '2.0.0' } });
});

test('the shared discovery builder keeps optional-label support for full watches', async () => {
  const observed = await docker.addImageDetailsToContainer({ ...summary(), Labels: undefined });
  expect(observed?.labels).toEqual({});
  expect(store.getContainer('new')).toBeUndefined();
});

test.each(['abcdef123456_service', 'service-old-1770000000000'])(
  'retains policy when a confirmed recreation leaves its old container temporarily renamed (%s)',
  async (oldName) => {
    const oldId = 'abcdef123456789';
    seed(oldId, { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
    list.mockResolvedValue([summary(oldId, oldName), summary('new')]);
    inspect.mockImplementation(async (id) => inspection(id, id === oldId ? oldName : 'service'));
    const result = await docker.refreshInventory();
    expect(result.removedIds).toEqual([oldId]);
    expect(store.getContainer(oldId)).toBeUndefined();
    expect(store.getContainer('new')).toMatchObject({
      updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' },
    });
  },
);

test('does not remove a renamed old container when the replacement cannot be inspected', async () => {
  const oldId = 'abcdef123456789';
  seed(oldId);
  list.mockResolvedValue([summary(oldId, 'abcdef123456_service'), summary('new')]);
  inspect.mockImplementation(async (id) => {
    if (id === 'new') throw new Error('replacement unavailable');
    return inspection(id, 'abcdef123456_service');
  });
  const result = await docker.refreshInventory();
  expect(result.removedIds).toEqual([]);
  expect(store.getContainer(oldId)).toBeDefined();
});

test('does not remove a same-name sibling without an inspected recreation alias', async () => {
  seed('old');
  list.mockResolvedValue([summary('old'), summary('new')]);
  const result = await docker.refreshInventory();
  expect(result.removedIds).toEqual([]);
  expect(store.getContainer('old')).toBeDefined();
});

test('defers a same-identity replacement when its old record cannot be safely reconciled', async () => {
  seed('old', { updatePolicyOverrides: { snoozeUntil: '2027-01-01T00:00:00.000Z' } });
  inspect.mockImplementation(async (id) => {
    if (id === 'old') throw new Error('old inspection unavailable');
    return inspection(id);
  });
  const result = await docker.refreshInventory();
  expect(result.authoritative).toBe(false);
  expect(store.getContainer('old')).toBeDefined();
  expect(store.getContainer('new')).toBeUndefined();
});

test('reads the image by ID, not the moved tag, when the listing omits a stored container', async () => {
  seed('known');
  list.mockResolvedValue([]);
  inspect.mockResolvedValue({
    ...inspection('known'),
    Image: 'sha256:v1',
    Config: { Image: 'nginx:latest', Labels: { 'dd.action.include': 'local' } },
  });
  const labelsByRef: Record<string, Record<string, string>> = {
    'sha256:v1': { 'dd.action.include': 'local' },
    'nginx:latest': {},
  };
  docker.dockerApi.getImage = vi.fn().mockImplementation((ref: string) => ({
    inspect: vi.fn().mockResolvedValue({
      Id: 'image-new',
      RepoTags: ['nginx:1.0.0'],
      RepoDigests: ['nginx@sha256:abc'],
      Architecture: 'amd64',
      Os: 'linux',
      Config: { Labels: labelsByRef[ref] },
    }),
  })) as unknown as Dockerode['getImage'];
  const result = await docker.refreshInventory();
  expect(docker.dockerApi.getImage).toHaveBeenCalledWith('sha256:v1');
  const refreshed = result.containers.find((container) => container.id === 'known');
  expect(refreshed).toBeDefined();
  expect(refreshed?.labels?.['dd.action.include']).toBeUndefined();
});

test('preserves a listed record that inspection reports as missing', async () => {
  const before = seed();
  list.mockResolvedValue([summary('known')]);
  inspect.mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 }));
  const result = await docker.refreshInventory();
  expect(result.removedIds).toEqual([]);
  expect(result.errors).toEqual([{ phase: 'inspect', id: 'known', message: 'not found' }]);
  expect(store.getContainer('known')).toEqual(before);
});

test('claims the listed container ids for the controller-local watcher', async () => {
  await docker.refreshInventory();
  expect(findControllerLocalWatcherClaimingContainerId('new')).toBe(docker.getId());
});

test('does not claim ids from a listing that went stale during inspection', async () => {
  const cancellation = new AbortController();
  inspect.mockImplementation(async () => {
    cancellation.abort();
    return inspection();
  });
  await docker.refreshInventory({ signal: cancellation.signal });
  expect(findControllerLocalWatcherClaimingContainerId('new')).toBeUndefined();
});

test('stops before inspecting anything when the request is aborted during listing', async () => {
  const cancellation = new AbortController();
  list.mockImplementation(async () => {
    cancellation.abort();
    return [summary()];
  });
  const result = await docker.refreshInventory({ signal: cancellation.signal });
  expect(result.errors).toEqual([
    { phase: 'stale', message: 'Watcher changed while refreshing inventory' },
  ]);
  expect(inspect).not.toHaveBeenCalled();
});

test('keeps an older refresh stale after a full scan and another refresh have run', async () => {
  let resolveFirst!: (value: ReturnType<typeof summary>[]) => void;
  list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
  );
  const first = docker.refreshInventory();
  await Promise.resolve();
  list.mockResolvedValue([]);
  await docker.getContainers();
  await docker.refreshInventory();
  resolveFirst([summary()]);
  expect((await first).errors).toContainEqual(expect.objectContaining({ phase: 'stale' }));
  expect(store.getContainer('new')).toBeUndefined();
});

test.each([
  ['oldest first', [summary('old', 'service-backup'), summary('new')]],
  ['newest first', [summary('new'), summary('old', 'service-backup')]],
])(
  'keeps a container renamed out of the way when its old name is reused, listed %s',
  async (_order, listing) => {
    seed('old');
    list.mockResolvedValue(listing);
    inspect.mockImplementation(async (id) =>
      inspection(id, id === 'old' ? 'service-backup' : 'service'),
    );
    const result = await docker.refreshInventory();
    expect(result).toMatchObject({ removedIds: [], errors: [], authoritative: true });
    expect(store.getContainer('old')?.name).toBe('service-backup');
    expect(store.getContainer('new')?.name).toBe('service');
  },
);

test('defers a replacement while any one of several same-name records remains', async () => {
  seed('gone');
  seed('unreadable');
  inspect.mockImplementation(async (id) => {
    if (id === 'gone') throw Object.assign(new Error('not found'), { statusCode: 404 });
    if (id === 'unreadable') throw new Error('timed out');
    return inspection(id);
  });
  const result = await docker.refreshInventory();
  expect(result.removedIds).toEqual(['gone']);
  expect(result.errors).toContainEqual({
    phase: 'ownership',
    id: 'new',
    message: 'Cannot confirm replacement while the prior container remains',
  });
  expect(store.getContainer('new')).toBeUndefined();
});

test('applies name filters to the inspected name of a container the listing omits', async () => {
  seed('known');
  docker.configuration = {
    ...docker.configuration,
    containers: { exclude: '^service$' },
  } as typeof docker.configuration;
  list.mockResolvedValue([]);
  inspect.mockResolvedValue(inspection('known', 'service', 'exited'));
  const result = await docker.refreshInventory();
  expect(result.removedIds).toEqual(['known']);
});

test.each([
  ['nginx:latest', [['nginx:latest']]],
  [undefined, []],
])(
  'reads image labels for an omitted container from its configured image (%s)',
  async (image, expectedCalls) => {
    seed('known');
    list.mockResolvedValue([]);
    inspect.mockResolvedValue({
      ...inspection('known', 'service', 'exited'),
      Config: { Image: image, Labels: { 'dd.action.include': 'local' } },
    });
    await docker.refreshInventory();
    expect(getImage.mock.calls).toEqual(expectedCalls);
  },
);
