import { hostname } from 'node:os';
import {
  buildFollowOwnerHostConfig,
  recordSharedNamespaceSharers,
  recreateSharedNamespaceDependents,
  restartSharedNamespaceSharers,
  type SharedNamespaceContainerSpec,
} from './SharedNamespaceDependents.js';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  hostname: vi.fn(() => 'test-runner'),
}));

const OLD_ID = 'a'.repeat(64);
const NEW_ID = 'b'.repeat(64);

describe('buildFollowOwnerHostConfig', () => {
  const resolveOwner = (reference: string) =>
    reference === OLD_ID || reference === OLD_ID.slice(0, 12)
      ? { kind: 'id' as const, newId: NEW_ID }
      : reference === 'vpn'
        ? { kind: 'name' as const, newId: NEW_ID }
        : undefined;

  test('returns undefined without a host config or any matching reference', () => {
    expect(buildFollowOwnerHostConfig(undefined, resolveOwner)).toBeUndefined();
    expect(
      buildFollowOwnerHostConfig(
        { NetworkMode: 'bridge', VolumesFrom: ['other', `${'c'.repeat(64)}:ro`] },
        resolveOwner,
      ),
    ).toBeUndefined();
    expect(
      buildFollowOwnerHostConfig({ NetworkMode: `container:${'c'.repeat(64)}` }, resolveOwner),
    ).toBeUndefined();
    expect(buildFollowOwnerHostConfig({ VolumesFrom: null }, resolveOwner)).toBeUndefined();
  });

  test('repoints a network namespace reference and keeps other settings', () => {
    expect(
      buildFollowOwnerHostConfig(
        { NetworkMode: `container:${OLD_ID.slice(0, 12)}`, Binds: ['/a:/a'] },
        resolveOwner,
      ),
    ).toEqual({ NetworkMode: `container:${NEW_ID}`, Binds: ['/a:/a'] });
  });

  test('repoints volumes_from by id keeping the mode, and keeps name references', () => {
    expect(
      buildFollowOwnerHostConfig(
        { VolumesFrom: [`${OLD_ID}:ro`, 'vpn:rw', 'other'] },
        resolveOwner,
      ),
    ).toEqual({ VolumesFrom: [`${NEW_ID}:ro`, 'vpn:rw', 'other'] });
  });

  test.each(['PidMode', 'IpcMode'])('repoints a %s reference by id or by name', (mode) => {
    for (const reference of [OLD_ID, OLD_ID.slice(0, 12), 'vpn']) {
      expect(
        buildFollowOwnerHostConfig({ [mode]: `container:${reference}` }, resolveOwner),
      ).toEqual({ [mode]: `container:${NEW_ID}` });
    }
  });

  test('repoints every namespace borrowed at once', () => {
    const borrowed = `container:${OLD_ID}`;
    const followed = `container:${NEW_ID}`;
    expect(
      buildFollowOwnerHostConfig(
        { NetworkMode: borrowed, PidMode: borrowed, IpcMode: borrowed },
        resolveOwner,
      ),
    ).toEqual({ NetworkMode: followed, PidMode: followed, IpcMode: followed });
  });

  test.each([
    { IpcMode: 'shareable' },
    { IpcMode: 'private' },
    { IpcMode: 'host' },
    { PidMode: 'host' },
    { PidMode: '', IpcMode: '' },
  ])('does not take %o for a reference', (hostConfig) => {
    const resolve = vi.fn(() => ({ kind: 'id' as const, newId: NEW_ID }));

    expect(buildFollowOwnerHostConfig(hostConfig, resolve)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });
});

type Spec = SharedNamespaceContainerSpec;

function createApi(initial: Record<string, Spec>) {
  const specs = new Map<string, Spec>(Object.values(initial).map((spec) => [spec.Id, spec]));
  const byRef = (identifier: string) =>
    specs.get(identifier) ?? [...specs.values()].find((spec) => spec.Name === `/${identifier}`);
  return {
    specs,
    listContainers: vi.fn(async () => [...specs.keys()].map((Id) => ({ Id }))),
    getContainer: vi.fn((identifier: string) => ({
      inspect: vi.fn(async () => {
        const spec = byRef(identifier);
        if (!spec) {
          throw new Error(`no such container ${identifier}`);
        }
        return spec;
      }),
    })),
  };
}

/** A recreate double that swaps the container for one with a new id, like Docker would. */
function createRecreate(api: ReturnType<typeof createApi>, calls: Array<[string, unknown]> = []) {
  return vi.fn(async (spec: Spec, hostConfig: unknown) => {
    calls.push([spec.Name, hostConfig]);
    api.specs.delete(spec.Id);
    api.specs.set(`new-${spec.Id}`, {
      ...spec,
      Id: `new-${spec.Id}`,
      HostConfig: hostConfig as Spec['HostConfig'],
    });
    return { id: `new-${spec.Id}` };
  });
}

function createLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

const owner: Spec = { Id: NEW_ID, Name: '/vpn', HostConfig: {} };

describe('recreateSharedNamespaceDependents', () => {
  test('recreates only containers borrowing from the previous owner', async () => {
    const api = createApi({
      [NEW_ID]: owner,
      d1: { Id: 'd1', Name: '/app', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
      d2: { Id: 'd2', Name: '/unrelated', HostConfig: { NetworkMode: 'bridge' } },
      d3: { Id: 'd3', Name: '/sidecar', HostConfig: { VolumesFrom: ['vpn'] } },
      gone: { Id: 'gone', Name: '/gone', HostConfig: {} },
    });
    api.getContainer.mockImplementationOnce(api.getContainer).mockImplementation((id: string) => ({
      inspect: vi.fn(async () => {
        if (id === 'gone') {
          throw Object.assign(new Error('removed meanwhile'), { statusCode: 404 });
        }
        return api.specs.get(id) ?? [...api.specs.values()].find((s) => s.Name === `/${id}`)!;
      }),
    }));
    const calls: Array<[string, unknown]> = [];
    const log = createLog();

    const result = await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: log,
      recreateDependent: createRecreate(api, calls),
    });

    expect(result.failures).toEqual([]);
    expect(calls).toEqual([
      ['/app', { NetworkMode: `container:${NEW_ID}` }],
      ['/sidecar', { VolumesFrom: ['vpn'] }],
    ]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Recreate app'));
  });

  test.each(['PidMode', 'IpcMode'])('recreates a container borrowing through %s', async (mode) => {
    const api = createApi({
      [NEW_ID]: owner,
      d1: { Id: 'd1', Name: '/app', HostConfig: { [mode]: `container:${OLD_ID}` } },
      d2: { Id: 'd2', Name: '/unrelated', HostConfig: { PidMode: 'host', IpcMode: 'private' } },
    });
    const calls: Array<[string, unknown]> = [];

    await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: createRecreate(api, calls),
    });

    expect(calls).toEqual([['/app', { [mode]: `container:${NEW_ID}` }]]);
  });

  test('orders and rewrites namespaces borrowed from different owners', async () => {
    const api = createApi({
      [NEW_ID]: owner,
      // Listed first, so it has to wait for both containers it borrows from.
      leaf: {
        Id: 'leaf',
        Name: '/leaf',
        HostConfig: {
          NetworkMode: `container:${OLD_ID}`,
          PidMode: 'container:pid-owner',
          IpcMode: 'container:ipc-owner',
        },
      },
      pid: {
        Id: 'pid-owner',
        Name: '/pid',
        HostConfig: { PidMode: `container:${OLD_ID}` },
      },
      ipc: {
        Id: 'ipc-owner',
        Name: '/ipc',
        HostConfig: { IpcMode: `container:${OLD_ID}` },
      },
    });
    const calls: Array<[string, unknown]> = [];

    const result = await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: createRecreate(api, calls),
    });

    expect(result.failures).toEqual([]);
    expect(calls).toEqual([
      ['/pid', { PidMode: `container:${NEW_ID}` }],
      ['/ipc', { IpcMode: `container:${NEW_ID}` }],
      [
        '/leaf',
        {
          NetworkMode: `container:${NEW_ID}`,
          PidMode: 'container:new-pid-owner',
          IpcMode: 'container:new-ipc-owner',
        },
      ],
    ]);
  });

  test('recurses into borrowers of a recreated borrower with the new id', async () => {
    const api = createApi({
      [NEW_ID]: owner,
      mid: { Id: 'mid', Name: '/mid', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
      leaf: { Id: 'leaf', Name: '/leaf', HostConfig: { NetworkMode: 'container:mid' } },
    });
    const calls: Array<[string, unknown]> = [];

    await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: createRecreate(api, calls),
    });

    expect(calls).toEqual([
      ['/mid', { NetworkMode: `container:${NEW_ID}` }],
      ['/leaf', { NetworkMode: 'container:new-mid' }],
    ]);
  });

  test('rewrites every reference of a container that depends on several recreated ones (A, B, C)', async () => {
    // B uses A's network. C uses A's network and B's volumes. Listed C first to
    // prove ordering comes from the dependencies, not from list order.
    const api = createApi({
      [NEW_ID]: owner,
      c: {
        Id: 'c',
        Name: '/c',
        HostConfig: { NetworkMode: `container:${OLD_ID}`, VolumesFrom: ['b:ro', 'unrelated'] },
      },
      b: { Id: 'b-id', Name: '/b', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
    });
    const calls: Array<[string, unknown]> = [];

    const result = await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: createRecreate(api, calls),
    });

    expect(result.failures).toEqual([]);
    expect(calls).toEqual([
      ['/b', { NetworkMode: `container:${NEW_ID}` }],
      ['/c', { NetworkMode: `container:${NEW_ID}`, VolumesFrom: ['b:ro', 'unrelated'] }],
    ]);
  });

  test('moves a volumes_from id reference to the recreated container id', async () => {
    const api = createApi({
      [NEW_ID]: owner,
      b: { Id: 'e'.repeat(64), Name: '/b', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
      c: {
        Id: 'c',
        Name: '/c',
        HostConfig: { VolumesFrom: [`${'e'.repeat(64)}:ro`] },
      },
    });
    const calls: Array<[string, unknown]> = [];

    await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: createRecreate(api, calls),
    });

    expect(calls[1]).toEqual(['/c', { VolumesFrom: [`new-${'e'.repeat(64)}:ro`] }]);
  });

  test('warns and gives up when the owner or the container list cannot be read', async () => {
    const log = createLog();
    const recreateDependent = vi.fn();

    const result = await recreateSharedNamespaceDependents({
      dockerApi: {
        listContainers: vi.fn(),
        getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(new Error('gone')) })),
      },
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: log,
      recreateDependent,
    });

    expect(result.unchecked).toEqual([expect.stringContaining('vpn (gone)')]);
    expect(result.failures).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('vpn (gone)'));
    expect(recreateDependent).not.toHaveBeenCalled();
  });

  test('reports a failed borrower, still handles siblings and skips what depended on it', async () => {
    const api = createApi({
      [NEW_ID]: owner,
      bad: { Id: 'bad', Name: '/bad', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
      child: { Id: 'child', Name: '/child', HostConfig: { VolumesFrom: ['bad'] } },
      good: { Id: 'good', Name: '/good', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
    });
    const calls: Array<[string, unknown]> = [];
    const okRecreate = createRecreate(api, calls);
    const recreateDependent = vi.fn(async (spec: Spec, hostConfig: unknown) => {
      if (spec.Name === '/bad') {
        throw new Error('create failed');
      }
      return okRecreate(spec, hostConfig as never);
    });
    const log = createLog();

    const result = await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: log,
      recreateDependent,
    });

    expect(calls.map(([name]) => name)).toEqual(['/good']);
    expect(result.failures).toEqual([
      'Unable to recreate bad (create failed)',
      expect.stringContaining('Skipped child'),
    ]);
  });

  test('reports containers caught in a circular reference instead of looping', async () => {
    const api = createApi({
      [NEW_ID]: owner,
      x: {
        Id: 'x',
        Name: '/x',
        HostConfig: { NetworkMode: `container:${OLD_ID}`, VolumesFrom: ['y'] },
      },
      y: { Id: 'y', Name: '/y', HostConfig: { VolumesFrom: ['x'] } },
    });

    const result = await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: createRecreate(api),
    });

    expect(result.failures).toEqual([expect.stringContaining('circular')]);
  });

  /** An API whose inspect of `flaky` fails with each error in turn before answering. */
  function createFlakyApi(errors: unknown[], names?: string[]) {
    const api = createApi({
      [NEW_ID]: owner,
      flaky: { Id: 'flaky', Name: '/flaky', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
    });
    const inspect = api.getContainer.getMockImplementation()!;
    const pending = [...errors];
    let attempts = 0;
    api.getContainer.mockImplementation((identifier: string) => {
      if (identifier !== 'flaky') {
        return inspect(identifier);
      }
      attempts += 1;
      const error = pending.shift();
      return error ? { inspect: vi.fn().mockRejectedValue(error) } : inspect(identifier);
    });
    api.listContainers.mockImplementation(async () =>
      [...api.specs.keys()].map((Id) => ({ Id, ...(names ? { Names: names } : {}) })),
    );
    return { api, attempts: () => attempts };
  }

  async function recreateFlaky(api: ReturnType<typeof createApi>) {
    const calls: Array<[string, unknown]> = [];
    const log = createLog();
    const result = await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: log,
      recreateDependent: createRecreate(api, calls),
    });
    return { result, calls, log };
  }

  test('drops a container that is gone without retrying', async () => {
    const { api, attempts } = createFlakyApi([
      Object.assign(new Error('gone'), { statusCode: 404 }),
    ]);

    const { result, calls } = await recreateFlaky(api);

    expect(attempts()).toBe(1);
    expect(calls).toEqual([]);
    expect(result).toEqual({ failures: [], unchecked: [] });
  });

  test('does not take a proxy error naming no such container as a removal', async () => {
    const proxy = Object.assign(new Error('upstream: no such container'), { statusCode: 500 });
    const { api, attempts } = createFlakyApi([proxy, proxy]);

    const { result } = await recreateFlaky(api);

    expect(attempts()).toBe(2);
    expect(result.unchecked).toEqual([expect.stringContaining('Unable to check whether flaky')]);
  });

  test('retries a failed inspect once and recreates the borrower it finds', async () => {
    const { api } = createFlakyApi([new Error('socket hang up')]);

    const { result, calls } = await recreateFlaky(api);

    expect(calls.map(([name]) => name)).toEqual(['/flaky']);
    expect(result.failures).toEqual([]);
  });

  test('stays quiet when the retry finds the container gone', async () => {
    const { api, attempts } = createFlakyApi([
      new Error('socket hang up'),
      Object.assign(new Error('gone'), { statusCode: 404 }),
    ]);

    const { result } = await recreateFlaky(api);

    expect(attempts()).toBe(2);
    expect(result.failures).toEqual([]);
  });

  test.each([
    ['its name', ['/flaky'], 'flaky'],
    ['its id when the list carries no name', undefined, 'flaky'],
  ])('reports a container that could not be checked by %s', async (_how, names, label) => {
    const { api, attempts } = createFlakyApi(
      [new Error('boom'), Object.assign(new Error('still boom'), { statusCode: 500 })],
      names,
    );

    const { result, calls, log } = await recreateFlaky(api);

    const message = `Unable to check whether ${label} shares the namespace or volumes of vpn (still boom)`;
    expect(attempts()).toBe(2);
    expect(calls).toEqual([]);
    expect(result).toEqual({ failures: [], unchecked: [message] });
    expect(log.warn).toHaveBeenCalledWith(message);
  });
});

describe('a Docker API that stops answering', () => {
  const OTHER_ID = 'c'.repeat(64);
  const hang = () => new Promise<never>(() => {});

  function setup() {
    vi.useFakeTimers();
    const api = createApi({
      owner: { Id: NEW_ID, Name: '/vpn' },
      other: { Id: OTHER_ID, Name: '/other' },
    });
    const run = async () => {
      const result = recreateSharedNamespaceDependents({
        dockerApi: api,
        previousContainerId: OLD_ID,
        containerName: 'vpn',
        logContainer: { info: vi.fn(), warn: vi.fn() },
        recreateDependent: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(30_000);
      return result;
    };
    return { api, run };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  test('reports a container that never answers, without asking it twice', async () => {
    const { api, run } = setup();
    const inspect = vi.fn(hang);
    const real = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((id) =>
      id === OTHER_ID ? ({ inspect } as never) : real(id),
    );

    const { failures, unchecked } = await run();

    expect(failures).toEqual([]);
    expect(unchecked).toEqual([expect.stringContaining('inspect did not answer within 30000ms')]);
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  test('gives up when the listing never answers', async () => {
    const { api, run } = setup();
    api.listContainers.mockImplementation(hang);

    const { unchecked } = await run();

    expect(unchecked).toEqual([
      expect.stringContaining('container listing did not answer within 30000ms'),
    ]);
  });
});

describe('a recreated dependent that cannot be read back', () => {
  afterEach(() => vi.useRealTimers());

  test('is reported as failed after the read deadline', async () => {
    vi.useFakeTimers();
    const api = createApi({
      [NEW_ID]: owner,
      d1: {
        Id: 'd1',
        Name: '/app',
        HostConfig: { NetworkMode: `container:${OLD_ID}` },
        State: { Running: true },
      },
    });
    const inspect = api.getContainer.getMockImplementation()!;
    let recreated = false;
    api.getContainer.mockImplementation((identifier: string) =>
      recreated ? { inspect: vi.fn(() => new Promise<never>(() => {})) } : inspect(identifier),
    );

    const pending = recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: vi.fn(async () => {
        recreated = true;
        return { id: 'new-d1' };
      }),
    });
    // Three tries of 30 s each.
    await vi.advanceTimersByTimeAsync(91_000);

    await expect(pending).resolves.toMatchObject({
      failures: [expect.stringContaining('did not answer within 30000ms')],
    });
  });
});

const BEFORE = '2026-01-01T00:00:00Z';
const AFTER = '2026-01-01T00:10:00Z';
const up = { State: { Running: true, StartedAt: BEFORE } };
const killed = { State: { Running: false, ExitCode: 137, StartedAt: BEFORE } };
const stopped = { State: { Running: false, ExitCode: 0, StartedAt: BEFORE } };

/** A daemon where `restart` brings a container up, after its owner, unless told otherwise. */
function createSharerApi(specs: Record<string, Spec>) {
  const api = createApi(specs);
  const restarted: string[] = [];
  const restartErrors = new Map<string, Error>();
  const stayDown = new Set<string>();
  const inspectOnly = api.getContainer;
  let minute = 10;
  const getContainer = vi.fn((identifier: string) => ({
    ...inspectOnly(identifier),
    restart: vi.fn(async (_options?: { t: number }) => {
      const spec = api.specs.get(identifier)!;
      restarted.push(spec.Name.slice(1));
      const error = restartErrors.get(identifier);
      if (error) {
        throw error;
      }
      minute += 1;
      api.specs.set(identifier, {
        ...spec,
        State: { Running: !stayDown.has(identifier), StartedAt: `2026-01-01T00:${minute}:00Z` },
      });
    }),
  }));
  return Object.assign(api, { getContainer, restarted, restartErrors, stayDown });
}

const oldOwner = (overrides = {}): Spec => ({
  Id: OLD_ID,
  Name: '/vpn',
  HostConfig: {},
  State: { Running: true, StartedAt: BEFORE },
  ...overrides,
});

const sharer = (name: string, hostConfig: Spec['HostConfig'], state: object = up): Spec => ({
  Id: name,
  Name: `/${name}`,
  HostConfig: hostConfig,
  ...state,
});

const borrowed = `container:${OLD_ID}`;

/** A recreate double that starts what Docker would start. */
function createStartingRecreate(api: ReturnType<typeof createApi>, down: string[] = []) {
  return vi.fn(async (spec: Spec, hostConfig: unknown) => {
    api.specs.delete(spec.Id);
    api.specs.set(`new-${spec.Id}`, {
      ...spec,
      Id: `new-${spec.Id}`,
      HostConfig: hostConfig as Spec['HostConfig'],
      State: {
        Running:
          !down.includes(spec.Id) &&
          (spec.State?.Running === true || spec.startAfterRecreate === true),
      },
    });
    return { id: `new-${spec.Id}` };
  });
}

const startFlags = (recreate: ReturnType<typeof createStartingRecreate>) =>
  Object.fromEntries(
    recreate.mock.calls.map(([spec]) => [spec.Name.slice(1), spec.startAfterRecreate === true]),
  );

type Recorded = Awaited<ReturnType<typeof recordSharedNamespaceSharers>>;

const follow = (
  api: unknown,
  recreateDependent: unknown,
  record?: Recorded,
  onReplaced?: (oldId: string, newId: string) => void,
) =>
  recreateSharedNamespaceDependents({
    record,
    onReplaced,
    dockerApi: api as never,
    previousContainerId: OLD_ID,
    containerName: 'vpn',
    logContainer: createLog(),
    recreateDependent: recreateDependent as never,
  });

const rejoin = (api: unknown, record?: Recorded, log = createLog()) =>
  restartSharedNamespaceSharers({
    record,
    dockerApi: api,
    ownerId: OLD_ID,
    containerName: 'vpn',
    logContainer: log,
  });

/** What the daemon does when the owner stops: its PID namespace takes its members with it. */
function stopOwner(api: ReturnType<typeof createApi>, ...ids: string[]) {
  for (const id of ids) {
    api.specs.set(id, { ...api.specs.get(id)!, ...killed });
  }
}

describe('sharers recorded before the owner is stopped', () => {
  const tree = () => ({
    pid: sharer('pid', { PidMode: borrowed }),
    leaf: sharer('leaf', { PidMode: 'container:pid' }),
    off: sharer('off', { PidMode: borrowed }, killed),
    other: sharer('other', { NetworkMode: 'bridge' }),
  });

  test('starts the ones that were running, and only those, once recreated', async () => {
    const api = createSharerApi(tree());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    stopOwner(api, 'pid', 'leaf');
    api.specs.set(NEW_ID, { ...owner });
    api.getContainer.mockClear();
    const recreate = createStartingRecreate(api);

    const result = await follow(api, recreate, record);

    expect(result.failures).toEqual([]);
    expect(startFlags(recreate)).toEqual({ pid: true, leaf: true, off: false });
    // A host config never changes, so a container that borrows nothing is not read twice.
    expect(api.getContainer).not.toHaveBeenCalledWith('other');
  });

  test('reports a sharer that was running and is not running after being recreated', async () => {
    const api = createSharerApi({ pid: sharer('pid', { PidMode: borrowed }) });
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    stopOwner(api, 'pid');
    api.specs.set(NEW_ID, { ...owner });

    const result = await follow(api, createStartingRecreate(api, ['pid']), record);

    expect(result.failures).toEqual([
      'pid was running before but is not running after being recreated',
    ]);
  });

  test('keeps two Docker hosts with the same ids apart', async () => {
    const here = createSharerApi({ pid: sharer('pid', { PidMode: borrowed }) });
    const there = createSharerApi({ pid: sharer('pid', { PidMode: borrowed }, stopped) });
    const record = await recordSharedNamespaceSharers(here, oldOwner(), createLog());
    await recordSharedNamespaceSharers(there, oldOwner(), createLog());
    stopOwner(here, 'pid');
    here.specs.set(NEW_ID, { ...owner });
    const recreate = createStartingRecreate(here);

    await follow(here, recreate, record);

    expect(startFlags(recreate)).toEqual({ pid: true });
  });

  test('names a killed PID sharer it has no record for and leaves it stopped', async () => {
    const api = createSharerApi({
      [NEW_ID]: owner,
      gone: sharer('gone', { PidMode: borrowed }, killed),
      clean: sharer('clean', { PidMode: borrowed }, stopped),
      ipc: sharer('ipc', { IpcMode: borrowed }, killed),
    });
    const recreate = createStartingRecreate(api);

    const result = await follow(api, recreate);

    expect(startFlags(recreate)).toEqual({ gone: false, clean: false, ipc: false });
    expect(result.failures).toEqual([
      "gone was already exited (137) and there's no record it was running, so it was left stopped",
    ]);
  });

  test.each([
    [borrowed, 'containers still referencing the old network namespace'],
    ['container:vpn', 'containers that may still use the old network namespace'],
  ])(
    'names the network sharer with %s when reading the replacement stalls',
    async (mode, message) => {
      vi.useFakeTimers();
      try {
        const api = createSharerApi({ sidecar: sharer('sidecar', { NetworkMode: mode }) });
        const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
        api.listContainers.mockImplementation(async () =>
          [...api.specs.values()].map(({ Id, Name, HostConfig }) => ({
            Id,
            Names: [Name],
            HostConfig,
          })),
        );
        api.getContainer.mockReturnValueOnce({ inspect: () => new Promise(() => {}) } as never);
        const result = follow(api, createStartingRecreate(api), record);

        await vi.advanceTimersByTimeAsync(120_000);

        expect((await result).unchecked).toEqual([expect.stringContaining(`${message}: sidecar`)]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test.each(['replacement', 'rollback'])(
    'names recorded network sharers when listing stalls after %s',
    async (direction) => {
      vi.useFakeTimers();
      try {
        const api = createSharerApi({
          sidecar: sharer('sidecar', { NetworkMode: borrowed }),
          pid: sharer('pid', { PidMode: borrowed }),
        });
        const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
        api.specs.set(NEW_ID, owner);
        api.specs.set(OLD_ID, oldOwner({ State: { Running: true, StartedAt: '2026-01-02' } }));
        api.listContainers.mockImplementation(() => new Promise(() => {}));
        const result =
          direction === 'replacement'
            ? follow(api, createStartingRecreate(api), record).then(({ unchecked }) => unchecked)
            : rejoin(api, record);

        await vi.advanceTimersByTimeAsync(120_000);

        expect(await result).toEqual([
          expect.stringContaining(
            'containers that may still use the old network namespace: sidecar',
          ),
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('names missing sharers that Docker did not remove with AutoRemove', async () => {
    const api = createSharerApi({
      sidecar: sharer('sidecar', { NetworkMode: borrowed }),
      stopped: sharer('stopped', { NetworkMode: borrowed }, killed),
    });
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.clear();
    api.specs.set(NEW_ID, owner);
    api.specs.set(OLD_ID, oldOwner({ State: { Running: true, StartedAt: '2026-01-02' } }));
    const recreate = createStartingRecreate(api);
    const messages = [
      'sidecar was present before vpn stopped but is now missing',
      'stopped was present before vpn stopped but is now missing',
    ];

    expect((await follow(api, recreate, record)).failures).toEqual(messages);
    expect(await rejoin(api, record)).toEqual(messages);
    expect(recreate).not.toHaveBeenCalled();
  });

  test('does not report a listed but unreadable sharer as missing', async () => {
    const api = createSharerApi({ sidecar: sharer('sidecar', { NetworkMode: borrowed }) });
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(NEW_ID, owner);
    api.specs.set(OLD_ID, oldOwner({ State: { Running: true, StartedAt: '2026-01-02' } }));
    const getContainer = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((id) =>
      id === 'sidecar'
        ? { inspect: vi.fn().mockRejectedValue(new Error('daemon busy')) }
        : getContainer(id),
    );

    const result = await follow(api, createStartingRecreate(api), record);
    expect(result.failures).toEqual([]);
    expect(result.unchecked).toEqual([expect.stringContaining('daemon busy')]);
    expect(await rejoin(api, record)).toEqual([expect.stringContaining('daemon busy')]);
  });

  test('reports an AutoRemove sharer that the stop removed', async () => {
    const api = createSharerApi({ pid: sharer('pid', { PidMode: borrowed, AutoRemove: true }) });
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.delete('pid');
    api.specs.set(NEW_ID, { ...owner });

    const result = await follow(api, createStartingRecreate(api), record);

    expect(result.failures).toEqual([
      'pid was removed when vpn stopped (AutoRemove); recreate it manually',
    ]);
  });

  test('reads nothing for a stopped owner or an API that cannot list', async () => {
    const api = createSharerApi({ pid: sharer('pid', { PidMode: borrowed }) });

    await recordSharedNamespaceSharers(api, oldOwner({ State: { Running: false } }), createLog());
    await recordSharedNamespaceSharers({ getContainer: api.getContainer }, oldOwner(), createLog());

    expect(api.listContainers).not.toHaveBeenCalled();
    expect(api.getContainer).not.toHaveBeenCalled();
  });

  test('warns and records nothing when the containers cannot be listed', async () => {
    const api = createSharerApi({});
    api.listContainers.mockRejectedValue(new Error('proxy down'));
    const log = createLog();

    await expect(recordSharedNamespaceSharers(api, oldOwner(), log)).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to read which containers share a namespace of vpn (proxy down); one that stops with it may stay stopped',
    );
  });

  test('warns about one unreadable container and records the rest', async () => {
    const api = createSharerApi({ pid: sharer('pid', { PidMode: borrowed }) });
    const inspectOnly = api.getContainer.getMockImplementation()!;
    api.listContainers.mockResolvedValue([{ Id: 'broken' }, { Id: 'pid' }]);
    api.getContainer.mockImplementation((id: string) =>
      id === 'broken'
        ? { ...inspectOnly(id), inspect: vi.fn().mockRejectedValue(new Error('boom')) }
        : inspectOnly(id),
    );
    const log = createLog();

    const record = await recordSharedNamespaceSharers(api, oldOwner(), log);
    stopOwner(api, 'pid');
    api.specs.set(NEW_ID, { ...owner });
    api.listContainers.mockResolvedValue([{ Id: 'pid' }]);
    const recreate = createStartingRecreate(api);
    await follow(api, recreate, record);

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to check whether broken shares a namespace of vpn (boom)',
    );
    expect(startFlags(recreate)).toEqual({ pid: true });
  });

  test('gives up the record at the first read that never answers', async () => {
    vi.useFakeTimers();
    try {
      const api = createSharerApi({});
      api.listContainers.mockResolvedValue([{ Id: 'a' }, { Id: 'b' }]);
      const inspect = vi.fn(() => new Promise<never>(() => {}));
      api.getContainer.mockImplementation(() => ({ inspect, restart: vi.fn() }));
      const log = createLog();

      const recorded = recordSharedNamespaceSharers(api, oldOwner(), log);
      await vi.advanceTimersByTimeAsync(30_000);
      await recorded;

      expect(inspect).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('did not answer'));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('restarting sharers of an owner that was restarted', () => {
  const restartedOwner = oldOwner({ State: { Running: true, StartedAt: AFTER } });
  const everything = () => ({
    // Listed first, so it has to wait for the container it borrows from.
    leaf: sharer('leaf', { NetworkMode: 'container:pid' }),
    pid: sharer('pid', { PidMode: borrowed }),
    ipc: sharer('ipc', { IpcMode: borrowed }),
    net: sharer('net', { NetworkMode: borrowed }, { ...up, Config: { StopTimeout: 3 } }),
    volumes: sharer('volumes', { VolumesFrom: ['vpn'] }),
    off: sharer('off', { PidMode: borrowed }, stopped),
  });

  test('restarts what was running, in dependency order, but not volumes-only borrowers', async () => {
    const api = createSharerApi(everything());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    stopOwner(api, 'pid');
    api.specs.set(OLD_ID, restartedOwner);
    const log = createLog();

    await expect(rejoin(api, record, log)).resolves.toEqual([]);

    expect(api.restarted).toEqual(['pid', 'ipc', 'net', 'leaf']);
    expect(log.info).toHaveBeenCalledWith('Restart pid so it rejoins the namespace of vpn');
  });

  test('leaves them alone when the owner was never restarted', async () => {
    const api = createSharerApi(everything());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(OLD_ID, oldOwner());

    await rejoin(api, record);

    expect(api.restarted).toEqual([]);
  });

  test('leaves a sharer that already came back on its own', async () => {
    const api = createSharerApi({ pid: sharer('pid', { PidMode: borrowed }) });
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(OLD_ID, restartedOwner);
    api.specs.set('pid', {
      ...api.specs.get('pid')!,
      State: { Running: true, StartedAt: '2026-01-01T00:20:00Z' },
    });

    await rejoin(api, record);

    expect(api.restarted).toEqual([]);
  });

  test('without a record, restarts only sharers running since before the owner', async () => {
    const api = createSharerApi({
      [OLD_ID]: restartedOwner,
      stale: sharer('stale', { NetworkMode: borrowed }),
      fresh: sharer(
        'fresh',
        { NetworkMode: borrowed },
        { State: { Running: true, StartedAt: AFTER } },
      ),
      killedPid: sharer('killedPid', { PidMode: borrowed }, killed),
      behind: sharer('behind', { NetworkMode: 'container:killedPid' }),
      off: sharer('off', { IpcMode: borrowed }, stopped),
      untimed: sharer('untimed', { IpcMode: borrowed }, { State: { Running: true } }),
    });

    const failures = await rejoin(api);

    expect(api.restarted).toEqual(['stale']);
    expect(failures).toEqual([
      "killedPid was already exited (137) and there's no record it was running, so it was left stopped",
      "Skipped behind because a container it shares a namespace with isn't running",
    ]);
  });

  test('reports a failed restart and skips what depends on it', async () => {
    const api = createSharerApi({
      pid: sharer('pid', { PidMode: borrowed }),
      leaf: sharer('leaf', { NetworkMode: 'container:pid' }),
      ipc: sharer('ipc', { IpcMode: borrowed }),
    });
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(OLD_ID, restartedOwner);
    api.restartErrors.set('pid', new Error('no such process'));
    api.stayDown.add('ipc');

    await expect(rejoin(api, record)).resolves.toEqual([
      'Unable to restart pid (no such process)',
      "Skipped leaf because a container it shares a namespace with isn't running",
      'Unable to restart ipc (it is not running after the restart)',
    ]);
    expect(api.restarted).toEqual(['pid', 'ipc']);
  });

  test('passes the stop timeout of the sharer to the restart', async () => {
    const api = createSharerApi(everything());
    const restart = vi.fn();
    const inspectOnly = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((id: string) => ({ ...inspectOnly(id), restart }));
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(OLD_ID, restartedOwner);

    await rejoin(api, record);

    expect(restart).toHaveBeenCalledWith({ t: 3 });
  });

  test('reports an AutoRemove sharer that the stop removed', async () => {
    const api = createSharerApi({ pid: sharer('pid', { PidMode: borrowed, AutoRemove: true }) });
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.delete('pid');
    api.specs.set(OLD_ID, restartedOwner);

    await expect(rejoin(api, record)).resolves.toEqual([
      'pid was removed when vpn stopped (AutoRemove); recreate it manually',
    ]);
  });

  test('reports an owner or a sharer that cannot be read', async () => {
    const unreadable = createSharerApi({});

    await expect(rejoin(unreadable)).resolves.toEqual([
      expect.stringContaining('Unable to look for containers to restart after vpn'),
    ]);

    const api = createSharerApi({ [OLD_ID]: restartedOwner });
    const inspectOnly = api.getContainer.getMockImplementation()!;
    api.listContainers.mockResolvedValue([{ Id: 'broken' }]);
    api.getContainer.mockImplementation((id: string) =>
      id === 'broken'
        ? { ...inspectOnly(id), inspect: vi.fn().mockRejectedValue(new Error('boom')) }
        : inspectOnly(id),
    );

    await expect(rejoin(api)).resolves.toEqual([
      'Unable to check whether broken shares a namespace of vpn (boom)',
    ]);
  });

  test('does nothing on an API that cannot list', async () => {
    const api = createSharerApi({});

    await expect(rejoin({ getContainer: api.getContainer })).resolves.toEqual([]);
    expect(api.getContainer).not.toHaveBeenCalled();
  });
});

describe('a sharer that is this Drydock', () => {
  /** The hostname Docker gives a container by default: the start of its id. */
  const SELF_HOST = 'abc123def456';
  const custom = { Config: { Image: 'registry.local/tools/updater:1', Hostname: 'custom' } };

  beforeEach(() => {
    vi.mocked(hostname).mockReturnValue(SELF_HOST);
  });

  afterEach(() => {
    vi.mocked(hostname).mockReturnValue('test-runner');
  });

  const cases: Array<[string, Spec]> = [
    [
      'it runs a Drydock image',
      sharer(
        'self',
        { NetworkMode: borrowed },
        { ...up, Config: { Image: 'ghcr.io/codeswhat/drydock:1.10.0', Hostname: SELF_HOST } },
      ),
    ],
    [
      'its id starts with the hostname, whatever its image',
      { ...sharer('self', { IpcMode: borrowed }, { ...up, ...custom }), Id: `${SELF_HOST}789` },
    ],
    [
      'it has that hostname and a network of its own',
      sharer(
        'self',
        { PidMode: borrowed },
        { ...up, Config: { Image: 'registry.local/tools/updater:1', Hostname: SELF_HOST } },
      ),
    ],
    [
      'its environment is that of a Drydock image, on a renamed one',
      sharer(
        'self',
        { NetworkMode: borrowed },
        {
          ...up,
          Config: {
            Image: 'registry.local/dd:1',
            Env: ['PATH=/bin', 'WORKDIR=/home/node/app', 'DD_VERSION=1.10.0'],
          },
        },
      ),
    ],
  ];

  const stack = (self: Spec) => ({
    [self.Id]: self,
    behind: sharer('behind', { NetworkMode: `container:${self.Id}` }),
    other: sharer('other', { IpcMode: borrowed }),
    // On the owner's network, so its hostname is the owner's and says nothing about it.
    // Datadog has its users set DD_VERSION on their own containers.
    neighbour: sharer(
      'neighbour',
      { NetworkMode: borrowed },
      { ...up, Config: { Image: 'nginx:1', Hostname: SELF_HOST, Env: ['DD_VERSION=2.0'] } },
    ),
  });

  test.each(cases)('is not recreated when %s', async (_name, self) => {
    const api = createSharerApi({ ...stack(self), [NEW_ID]: owner });
    const recreate = createStartingRecreate(api);

    const result = await follow(api, recreate);

    expect(recreate.mock.calls.map(([spec]) => spec.Name)).toEqual(['/other', '/neighbour']);
    expect(result.failures).toEqual([
      'self looks like this Drydock, so it was not recreated; recreate it manually',
      'Skipped behind because a container it shares a namespace or volumes with could not be recreated',
    ]);
  });

  test.each(cases)('is not restarted when %s', async (_name, self) => {
    const api = createSharerApi(stack(self));
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(OLD_ID, oldOwner({ State: { Running: true, StartedAt: AFTER } }));

    const failures = await rejoin(api, record);

    expect(api.restarted).toEqual(['other', 'neighbour']);
    expect(failures).toEqual([
      'self looks like this Drydock, so it was not restarted; restart it manually',
      "Skipped behind because a container it shares a namespace with isn't running",
    ]);
  });

  test('does not take a hostname that is no container id for one', async () => {
    vi.mocked(hostname).mockReturnValue('a');
    const api = createSharerApi({
      [NEW_ID]: owner,
      abc: sharer('abc', { IpcMode: borrowed }, { ...up, ...custom }),
    });
    const recreate = createStartingRecreate(api);

    const result = await follow(api, recreate);

    expect(result.failures).toEqual([]);
    expect(recreate).toHaveBeenCalledTimes(1);
  });
});

describe('a chain of sharers, and sharers stopped during the update', () => {
  const restartedOwner = oldOwner({ State: { Running: true, StartedAt: AFTER } });
  const chain = () => ({
    net: sharer('net', { NetworkMode: borrowed }),
    // Started after the owner came back, and before the container it borrows from restarts.
    deep: sharer(
      'deep',
      { PidMode: 'container:net' },
      {
        State: { Running: true, StartedAt: '2026-01-01T00:10:30Z' },
      },
    ),
  });

  test.each([
    ['with a record', true],
    ['without one', false],
  ])('restarts what restarting its source left behind, %s', async (_name, recorded) => {
    const api = createSharerApi(chain());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(OLD_ID, restartedOwner);

    await expect(rejoin(api, recorded ? record : undefined)).resolves.toEqual([]);

    expect(api.restarted).toEqual(['net', 'deep']);
  });

  const stack = () => ({
    net: sharer('net', { NetworkMode: borrowed }),
    ipc: sharer('ipc', { IpcMode: borrowed }),
    pid: sharer('pid', { PidMode: borrowed }),
    pidOfPid: sharer('pidOfPid', { PidMode: 'container:pid' }),
    quit: sharer('quit', { PidMode: borrowed }),
    pidOfNet: sharer('pidOfNet', { PidMode: 'container:net' }),
  });
  /** The user stops some during the health gate, the owner's stop kills others. */
  function changeStates(api: ReturnType<typeof createSharerApi>) {
    stopOwner(api, 'pid', 'pidOfPid', 'ipc', 'pidOfNet');
    api.specs.set('net', { ...api.specs.get('net')!, ...stopped });
    api.specs.set('quit', { ...api.specs.get('quit')!, ...stopped });
  }

  test('recreates them without starting what is stopped for another reason', async () => {
    const api = createSharerApi(stack());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    changeStates(api);
    api.specs.set(NEW_ID, { ...owner });
    const recreate = createStartingRecreate(api);

    await expect(follow(api, recreate, record)).resolves.toEqual({ failures: [], unchecked: [] });

    expect(startFlags(recreate)).toEqual({
      net: false,
      ipc: false,
      pid: true,
      pidOfPid: true,
      quit: false,
      pidOfNet: false,
    });
  });

  test('restarts only what is still up or died with the owner', async () => {
    const api = createSharerApi(stack());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    changeStates(api);
    api.specs.set(OLD_ID, restartedOwner);

    await rejoin(api, record);

    expect(api.restarted).toEqual(['pid', 'pidOfPid']);
  });

  test('leaves a running borrower of a stopped sharer alone, but follows its volumes', async () => {
    const api = createSharerApi({
      [NEW_ID]: owner,
      net: sharer('net', { NetworkMode: borrowed }, stopped),
      app: sharer('app', { NetworkMode: 'container:net' }),
      leaf: sharer('leaf', { PidMode: 'container:app' }),
      vols: sharer('vols', { VolumesFrom: ['net'] }),
    });
    const recreate = createStartingRecreate(api);

    await expect(follow(api, recreate)).resolves.toEqual({
      failures: [
        "Skipped app because a container it shares a namespace with isn't running",
        'Skipped leaf because a container it shares a namespace or volumes with could not be recreated',
      ],
      unchecked: [],
    });

    expect(recreate.mock.calls.map(([spec]) => spec.Name.slice(1)).sort()).toEqual(['net', 'vols']);
  });

  const mixed = () => ({
    net: sharer('net', { NetworkMode: borrowed }),
    deep: sharer('deep', { PidMode: 'container:net' }),
    deeper: sharer('deeper', { PidMode: 'container:deep' }),
    off: sharer('off', { PidMode: 'container:net' }, killed),
  });

  test.each(['recreate', 'restart'])(
    'preserves a user stop after listing a dynamic PID sharer on %s',
    async (action) => {
      const needsRestart = action === 'restart';
      const api = createSharerApi({
        [needsRestart ? OLD_ID : NEW_ID]: needsRestart
          ? oldOwner({ State: { Running: true, StartedAt: AFTER } })
          : owner,
        net: sharer('net', { NetworkMode: borrowed }),
        pid: sharer('pid', { PidMode: 'container:net' }),
      });
      const original = api.getContainer.getMockImplementation()!;
      let sawPid = false;
      api.getContainer.mockImplementation((id: string) => {
        const handle = original(id);
        if (id !== 'pid') return handle;
        return {
          ...handle,
          inspect: vi.fn(async () => {
            const snapshot = await handle.inspect();
            if (!sawPid) {
              sawPid = true;
              // The first read returned running. The user stopped it before its owner.
              stopOwner(api, 'pid');
            }
            return snapshot;
          }),
        };
      });
      if (needsRestart) {
        await rejoin(api);
        expect(api.restarted).toEqual(['net']);
      } else {
        const recreate = createStartingRecreate(api);
        await follow(api, recreate);
        expect(startFlags(recreate)).toEqual({ net: false, pid: false });
      }
    },
  );

  test('names a PID sharer whose running state cannot be refreshed before its owner stops', async () => {
    const api = createSharerApi({
      [NEW_ID]: owner,
      net: sharer('net', { NetworkMode: borrowed }),
      pid: sharer('pid', { PidMode: 'container:net' }),
    });
    const original = api.getContainer.getMockImplementation()!;
    const readPid = vi
      .fn()
      .mockImplementationOnce(() => original('pid').inspect())
      .mockRejectedValueOnce(new Error('daemon unavailable'))
      .mockRejectedValueOnce(new Error('daemon unavailable'))
      .mockImplementation(() => original('pid').inspect());
    api.getContainer.mockImplementation((id) =>
      id === 'pid' ? { inspect: readPid } : original(id),
    );
    const recreate = createStartingRecreate(api);
    recreate.mockImplementationOnce(async (spec, hostConfig) => {
      stopOwner(api, 'pid');
      return createStartingRecreate(api)(spec, hostConfig);
    });

    const result = await follow(api, recreate);

    expect(result.failures).toContain(
      'Unable to check whether pid was still running before its PID owner stopped (daemon unavailable)',
    );
    expect(startFlags(recreate)).toEqual({ net: false, pid: false });
  });

  test('starts again what shared the PID namespace of a borrower it recreates', async () => {
    const api = createSharerApi(mixed());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(NEW_ID, { ...owner });
    const starting = createStartingRecreate(api);
    // Recreating `net` stops it, and its PID namespace takes its members with it.
    const recreate = vi.fn(async (spec: Spec, hostConfig: unknown) => {
      if (spec.Id === 'net') {
        stopOwner(api, 'deep', 'deeper');
      }
      return starting(spec, hostConfig);
    });

    await expect(follow(api, recreate, record)).resolves.toEqual({ failures: [], unchecked: [] });

    expect(startFlags(recreate)).toEqual({ net: false, deep: true, deeper: true, off: false });
  });

  test('restarts what shared the PID namespace of a borrower it restarts', async () => {
    const api = createSharerApi(mixed());
    const record = await recordSharedNamespaceSharers(api, oldOwner(), createLog());
    api.specs.set(OLD_ID, restartedOwner);
    const inspectAndRestart = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((id: string) => {
      const handle = inspectAndRestart(id);
      return id === 'net'
        ? {
            ...handle,
            restart: vi.fn(async () => {
              stopOwner(api, 'deep', 'deeper');
              await handle.restart();
            }),
          }
        : handle;
    });

    await expect(rejoin(api, record)).resolves.toEqual([]);

    expect(api.restarted).toEqual(['net', 'deep', 'deeper']);
  });

  // Joined after the owner had already died, so nothing recorded them.
  const unrecorded = () => ({
    net: sharer('net', { NetworkMode: borrowed }),
    deep: sharer('deep', { PidMode: 'container:net' }),
    off: sharer('off', { PidMode: 'container:net' }, killed),
  });
  const leftOff =
    "off was already exited (137) and there's no record it was running, so it was left stopped";

  test.each([
    ['no record at all', undefined],
    [
      'no entry in the record',
      { ownerStartedAt: BEFORE, sharers: new Map(), unrelated: new Set<string>() },
    ],
  ])(
    'starts again a sharer seen running that dies with a borrower, with %s',
    async (_n, record) => {
      const api = createSharerApi({ [NEW_ID]: owner, ...unrecorded() });
      const starting = createStartingRecreate(api);
      const recreate = vi.fn(async (spec: Spec, hostConfig: unknown) => {
        if (spec.Id === 'net') {
          stopOwner(api, 'deep');
        }
        return starting(spec, hostConfig);
      });

      await expect(follow(api, recreate, record)).resolves.toEqual({
        failures: [leftOff],
        unchecked: [],
      });

      expect(startFlags(recreate)).toEqual({ net: false, deep: true, off: false });
    },
  );

  test('restarts a sharer seen running that dies when a borrower is restarted', async () => {
    const api = createSharerApi({ [OLD_ID]: restartedOwner, ...unrecorded() });
    const inspectAndRestart = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((id: string) => {
      const handle = inspectAndRestart(id);
      return id === 'net'
        ? {
            ...handle,
            restart: vi.fn(async () => {
              stopOwner(api, 'deep');
              await handle.restart();
            }),
          }
        : handle;
    });

    await expect(rejoin(api)).resolves.toEqual([leftOff]);

    expect(api.restarted).toEqual(['net', 'deep']);
  });

  const siblings = () => ({
    a: sharer('a', { NetworkMode: borrowed }),
    b: sharer('b', { NetworkMode: borrowed }),
  });

  test('does not start a sibling stopped while an earlier one was recreated', async () => {
    const api = createSharerApi({ [NEW_ID]: owner, ...siblings() });
    const starting = createStartingRecreate(api);
    const recreate = vi.fn(async (spec: Spec, hostConfig: unknown) => {
      if (spec.Id === 'a') {
        api.specs.set('b', { ...api.specs.get('b')!, ...stopped });
      }
      return starting(spec, hostConfig);
    });

    await follow(api, recreate);

    expect(recreate.mock.calls.map(([spec]) => [spec.Name, spec.State?.Running])).toEqual([
      ['/a', true],
      ['/b', false],
    ]);
  });

  test('does not restart a sibling stopped while an earlier one was restarted', async () => {
    const api = createSharerApi({ [OLD_ID]: restartedOwner, ...siblings() });
    const inspectAndRestart = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((id: string) => {
      const handle = inspectAndRestart(id);
      return id === 'a'
        ? {
            ...handle,
            restart: vi.fn(async () => {
              api.specs.set('b', { ...api.specs.get('b')!, ...stopped });
              await handle.restart();
            }),
          }
        : handle;
    });

    await expect(rejoin(api)).resolves.toEqual([]);

    expect(api.restarted).toEqual(['a']);
  });

  test('reports the new id of each container it recreates', async () => {
    const api = createSharerApi({
      [NEW_ID]: owner,
      net: sharer('net', { NetworkMode: borrowed }),
    });
    const replaced = vi.fn();

    await follow(api, createStartingRecreate(api), undefined, replaced);

    expect(replaced).toHaveBeenCalledWith('net', 'new-net');
  });
});

describe('sharers watched after they are started', () => {
  const restartedOwner = oldOwner({ State: { Running: true, StartedAt: AFTER } });
  const dies = { State: { Running: false, ExitCode: 1, StartedAt: AFTER } };
  const loops = {
    State: { Running: true, Restarting: true, ExitCode: 1, StartedAt: AFTER },
    RestartCount: 3,
  };

  /** What inspecting `id` answers from `afterMs` on. */
  function later(api: ReturnType<typeof createApi>, id: string, change: object, afterMs: number) {
    setTimeout(() => api.specs.set(id, { ...api.specs.get(id)!, ...change }), afterMs);
  }
  const watch = (api: unknown, recreateDependent: unknown, onReplaced?: () => void) =>
    recreateSharedNamespaceDependents({
      dockerApi: api as never,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      recreateDependent: recreateDependent as never,
      graceMs: 1000,
      onReplaced,
    });
  const rewatch = (api: unknown) =>
    restartSharedNamespaceSharers({
      dockerApi: api,
      ownerId: OLD_ID,
      containerName: 'vpn',
      logContainer: createLog(),
      graceMs: 1000,
    });
  async function settle<T>(run: Promise<T>, ms: number): Promise<T | 'pending'> {
    let result: T | 'pending' = 'pending';
    void run.then((value) => {
      result = value;
    });
    await vi.advanceTimersByTimeAsync(ms);
    return result;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ['exits a moment after its start', dies],
    ['crash-loops under its restart policy', loops],
  ])('names a recreated sharer that %s', async (_name, change) => {
    const api = createSharerApi({ [NEW_ID]: owner, net: sharer('net', { NetworkMode: borrowed }) });
    const recreate = createStartingRecreate(api);

    const run = watch(api, recreate);
    later(api, 'new-net', change, 500);

    await expect(settle(run, 10_000)).resolves.toMatchObject({
      failures: ['net was running before but is not running after being recreated'],
    });
  });

  test.each([
    ['exits a moment after its restart', dies],
    ['crash-loops under its restart policy', loops],
  ])('names a restarted sharer that %s', async (_name, change) => {
    const api = createSharerApi({
      [OLD_ID]: restartedOwner,
      net: sharer('net', { NetworkMode: borrowed }),
    });

    const run = rewatch(api);
    later(api, 'net', change, 500);

    await expect(settle(run, 10_000)).resolves.toEqual([
      'Unable to restart net (it is not running after the restart)',
    ]);
  });

  const siblings = () => ({
    a: sharer('a', { NetworkMode: borrowed }),
    b: sharer('b', { NetworkMode: borrowed }),
    c: sharer('c', { NetworkMode: borrowed }),
  });

  test('watches recreated sharers side by side', async () => {
    const api = createSharerApi({ [NEW_ID]: owner, ...siblings() });

    const result = await settle(watch(api, createStartingRecreate(api)), 1000);

    expect(result).toEqual({ failures: [], unchecked: [] });
  });

  test('watches restarted sharers side by side', async () => {
    const api = createSharerApi({ [OLD_ID]: restartedOwner, ...siblings() });

    await expect(settle(rewatch(api), 1000)).resolves.toEqual([]);
  });

  const chain = () => ({
    net: sharer('net', { NetworkMode: borrowed }),
    deep: sharer('deep', { PidMode: 'container:net' }),
  });

  /** From `afterMs` on, inspecting `id` fails with `error`. */
  function failsLater(
    api: ReturnType<typeof createApi>,
    id: string,
    error: Error,
    afterMs: number,
  ) {
    const real = api.getContainer.getMockImplementation()!;
    setTimeout(() => {
      api.getContainer.mockImplementation((asked: string) =>
        asked === id ? { ...real(asked), inspect: vi.fn().mockRejectedValue(error) } : real(asked),
      );
    }, afterMs);
  }
  const stopsWhileWaiting = { State: { Running: false, ExitCode: 0, StartedAt: BEFORE } };

  test('does not start a sharer that was stopped while its source was watched', async () => {
    const api = createSharerApi({ [NEW_ID]: owner, ...chain() });
    const recreate = createStartingRecreate(api);

    const run = watch(api, recreate);
    later(api, 'deep', stopsWhileWaiting, 500);

    await expect(settle(run, 10_000)).resolves.toEqual({ failures: [], unchecked: [] });
    expect(startFlags(recreate)).toEqual({ net: false, deep: false });
    expect(recreate.mock.calls[1][0].State).toMatchObject({ Running: false });
  });

  test.each(['recreate', 'restart'])(
    'does not serialize independent grace periods on %s',
    async (action) => {
      const api = createSharerApi({
        [action === 'recreate' ? NEW_ID : OLD_ID]: action === 'recreate' ? owner : restartedOwner,
        a: sharer('a', { NetworkMode: borrowed }),
        aLeaf: sharer('aLeaf', { NetworkMode: 'container:a' }),
        b: sharer('b', { NetworkMode: borrowed }),
        bLeaf: sharer('bLeaf', { NetworkMode: 'container:b' }),
      });
      const recreate = createStartingRecreate(api);
      const run = action === 'recreate' ? watch(api, recreate) : rewatch(api);

      expect(await settle<unknown>(run, 2000)).toEqual(
        action === 'recreate' ? { failures: [], unchecked: [] } : [],
      );
    },
  );

  test('reads again the sharers that are reached after a wait', async () => {
    const api = createSharerApi({
      [NEW_ID]: owner,
      net: sharer('net', { NetworkMode: borrowed }),
      data: sharer('data', { PidMode: 'container:net' }, stopped),
      tail: sharer('tail', { VolumesFrom: ['data'] }),
    });
    const recreate = createStartingRecreate(api);

    const run = watch(api, recreate);
    later(api, 'tail', stopsWhileWaiting, 500);

    await settle(run, 10_000);
    expect(recreate.mock.calls.map(([spec]) => [spec.Name, spec.State?.Running])).toEqual([
      ['/net', true],
      ['/data', false],
      ['/tail', false],
    ]);
  });

  test('does not restart a sharer that was stopped while its source was watched', async () => {
    const api = createSharerApi({ [OLD_ID]: restartedOwner, ...chain() });

    const run = rewatch(api);
    later(api, 'deep', stopsWhileWaiting, 500);

    await expect(settle(run, 10_000)).resolves.toEqual([]);
    expect(api.restarted).toEqual(['net']);
  });

  test.each([
    ['recreate', watch],
    ['restart', rewatch],
  ])('skips a sharer removed while it waited to %s', async (action, run) => {
    const api = createSharerApi({
      [action === 'recreate' ? NEW_ID : OLD_ID]: action === 'recreate' ? owner : restartedOwner,
      ...chain(),
    });
    const recreate = createStartingRecreate(api);

    const running = run(api, recreate);
    failsLater(
      api,
      'deep',
      Object.assign(new Error('no such container'), { statusCode: 404 }),
      500,
    );
    const result = await settle<unknown>(running, 10_000);

    expect(result).toEqual(action === 'recreate' ? { failures: [], unchecked: [] } : []);
    expect(api.restarted).toEqual(action === 'recreate' ? [] : ['net']);
    expect(recreate).toHaveBeenCalledTimes(action === 'recreate' ? 1 : 0);
  });

  test.each([
    ['recreate', watch],
    ['restart', rewatch],
  ])('leaves alone a sharer it cannot read again to %s', async (action, run) => {
    const api = createSharerApi({
      [action === 'recreate' ? NEW_ID : OLD_ID]: action === 'recreate' ? owner : restartedOwner,
      ...chain(),
    });
    const recreate = createStartingRecreate(api);

    const running = run(api, recreate);
    failsLater(api, 'deep', Object.assign(new Error('daemon busy'), { statusCode: 500 }), 500);
    const result = await settle<unknown>(running, 10_000);

    const message = 'Unable to check deep again, so it was left alone (daemon busy)';
    expect(result).toEqual(
      action === 'recreate' ? { failures: [message], unchecked: [] } : [message],
    );
    expect(api.restarted).toEqual(action === 'recreate' ? [] : ['net']);
    expect(recreate).toHaveBeenCalledTimes(action === 'recreate' ? 1 : 0);
  });

  test('starts a borrower only once what it borrows from has stayed up', async () => {
    const api = createSharerApi({ [NEW_ID]: owner, ...chain() });
    const recreate = createStartingRecreate(api);

    const run = watch(api, recreate);
    await vi.advanceTimersByTimeAsync(999);
    expect(recreate).toHaveBeenCalledTimes(1);

    await expect(settle(run, 2000)).resolves.toEqual({ failures: [], unchecked: [] });
    expect(recreate).toHaveBeenCalledTimes(2);
  });

  test('leaves a borrower alone when what it borrows from did not stay up', async () => {
    const api = createSharerApi({ [NEW_ID]: owner, ...chain() });
    const recreate = createStartingRecreate(api);

    const run = watch(api, recreate);
    later(api, 'new-net', dies, 500);

    await expect(settle(run, 10_000)).resolves.toMatchObject({
      failures: [
        'net was running before but is not running after being recreated',
        "Skipped deep because a container it shares a namespace with isn't running",
      ],
    });
    expect(recreate).toHaveBeenCalledTimes(1);
  });

  test('restarts a borrower only if what it borrows from stayed up', async () => {
    const api = createSharerApi({ [OLD_ID]: restartedOwner, ...chain() });

    const run = rewatch(api);
    later(api, 'net', dies, 500);

    await expect(settle(run, 10_000)).resolves.toEqual([
      'Unable to restart net (it is not running after the restart)',
      "Skipped deep because a container it shares a namespace with isn't running",
    ]);
    expect(api.restarted).toEqual(['net']);
  });

  /** `id` can be listed and read until it is replaced, and never after. */
  function unreadableAfterStart(api: ReturnType<typeof createSharerApi>, id: string) {
    const readable = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((reference: string) => {
      const handle = readable(reference);
      return reference === id
        ? { ...handle, inspect: vi.fn().mockRejectedValue(new Error('proxy down')) }
        : handle;
    });
  }

  test('keeps the new id and goes on to the borrowers when the check cannot be made', async () => {
    const api = createSharerApi({ [NEW_ID]: owner, ...chain() });
    const recreate = createStartingRecreate(api);
    unreadableAfterStart(api, 'new-net');
    const replaced = vi.fn();

    const result = await settle(watch(api, recreate, replaced), 20_000);

    expect(result).toMatchObject({
      failures: [
        expect.stringMatching(/^net was recreated, but .*couldn't be checked.*proxy down/),
      ],
    });
    expect(replaced).toHaveBeenCalledWith('net', 'new-net');
    expect(recreate).toHaveBeenCalledTimes(2);
  });

  test('goes on to the borrowers when a restart cannot be checked', async () => {
    const api = createSharerApi({ [OLD_ID]: restartedOwner, ...chain() });
    const readable = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((reference: string) => {
      const handle = readable(reference);
      return reference === 'net' && api.restarted.includes('net')
        ? { ...handle, inspect: vi.fn().mockRejectedValue(new Error('proxy down')) }
        : handle;
    });

    await expect(settle(rewatch(api), 20_000)).resolves.toEqual([
      expect.stringMatching(/^Restarted net, but .*couldn't be checked.*proxy down/),
    ]);
    expect(api.restarted).toEqual(['net', 'deep']);
  });

  test('takes the new id from what was created, not from whatever holds the name', async () => {
    const api = createSharerApi({ [NEW_ID]: owner, net: sharer('net', { NetworkMode: borrowed }) });
    const recreate = createStartingRecreate(api);
    recreate.mockImplementationOnce(async (spec: Spec) => {
      api.specs.delete(spec.Id);
      api.specs.set('impostor', { ...spec, Id: 'impostor' });
      api.specs.set('new-net', { ...spec, Id: 'new-net', Name: '/net-moved' });
      return { id: 'new-net' };
    });
    const replaced = vi.fn();

    await settle(watch(api, recreate, replaced), 2000);

    expect(replaced).toHaveBeenCalledWith('net', 'new-net');
  });
});
