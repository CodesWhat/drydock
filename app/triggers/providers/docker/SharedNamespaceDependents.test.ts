import {
  buildFollowOwnerHostConfig,
  recreateSharedNamespaceDependents,
  type SharedNamespaceContainerSpec,
} from './SharedNamespaceDependents.js';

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
      d1: { Id: 'd1', Name: '/app', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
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
      }),
    });
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(pending).resolves.toMatchObject({
      failures: [expect.stringContaining('did not answer within 30000ms')],
    });
  });
});
