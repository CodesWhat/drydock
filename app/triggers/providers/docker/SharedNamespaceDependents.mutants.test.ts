import {
  recreateSharedNamespaceDependents,
  type SharedNamespaceContainerSpec,
} from './SharedNamespaceDependents.js';

type Spec = SharedNamespaceContainerSpec;

// Distinct head and tail, so a prefix and a suffix of the id can be told apart.
const OLD_ID = ['0123456789ab', 'cdef'.repeat(10), 'fedcba987654'].join('');
const NEW_ID = ['fedcba987654', '3210'.repeat(10), '0123456789ab'].join('');
const OTHER_ID = 'd'.repeat(64);

const owner: Spec = { Id: NEW_ID, Name: '/vpn', HostConfig: {} };

function createApi(specs: Spec[]) {
  const store = new Map<string, Spec>(specs.map((spec) => [spec.Id, spec]));
  const find = (identifier: string) =>
    store.get(identifier) ??
    [...store.values()].find((spec) => spec.Name.replace(/^\//, '') === identifier);
  return {
    store,
    listContainers: vi.fn(async () => [...store.keys()].map((Id) => ({ Id }))),
    getContainer: vi.fn((identifier: string) => ({
      inspect: vi.fn(async () => {
        const spec = find(identifier);
        if (!spec) {
          throw new Error(`no such container ${identifier}`);
        }
        return spec;
      }),
    })),
  };
}

function createRecreate(api: ReturnType<typeof createApi>, calls: Array<[string, unknown]> = []) {
  return vi.fn(async (spec: Spec, hostConfig: unknown) => {
    calls.push([spec.Name, hostConfig]);
    api.store.delete(spec.Id);
    api.store.set(`new-${spec.Id}`, {
      ...spec,
      Id: `new-${spec.Id}`,
      HostConfig: hostConfig as Spec['HostConfig'],
    });
    return { id: `new-${spec.Id}` };
  });
}

async function run(api: ReturnType<typeof createApi>, previousContainerId = OLD_ID) {
  const calls: Array<[string, unknown]> = [];
  const log = { info: vi.fn(), warn: vi.fn() };
  const result = await recreateSharedNamespaceDependents({
    dockerApi: api,
    previousContainerId,
    containerName: 'vpn',
    logContainer: log,
    recreateDependent: createRecreate(api, calls),
  });
  return { calls, log, result };
}

describe('abbreviated id references', () => {
  test('a 12 character id prefix follows the owner', async () => {
    const api = createApi([
      owner,
      { Id: 'd1', Name: '/app', HostConfig: { NetworkMode: `container:${OLD_ID.slice(0, 12)}` } },
    ]);
    const { calls } = await run(api);
    expect(calls).toEqual([['/app', { NetworkMode: `container:${NEW_ID}` }]]);
  });

  test('a prefix shorter than 12 characters does not match', async () => {
    const api = createApi([
      owner,
      { Id: 'd1', Name: '/app', HostConfig: { NetworkMode: `container:${OLD_ID.slice(0, 11)}` } },
    ]);
    const { calls, result } = await run(api);
    expect(calls).toEqual([]);
    expect(result.failures).toEqual([]);
  });

  test('the tail of an id is not an abbreviation of it', async () => {
    const api = createApi([
      owner,
      { Id: 'd1', Name: '/app', HostConfig: { NetworkMode: `container:${OLD_ID.slice(-12)}` } },
    ]);
    const { calls } = await run(api);
    expect(calls).toEqual([]);
  });
});

describe('listed containers', () => {
  test('a container without a host config is never a borrower and does not break the scan', async () => {
    const api = createApi([
      owner,
      { Id: 'bare', Name: '/bare' },
      { Id: 'd1', Name: '/app', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
    ]);
    const { calls, result } = await run(api);
    expect(result.failures).toEqual([]);
    expect(calls.map(([name]) => name)).toEqual(['/app']);
  });

  test('a container without network mode or volumes_from is left alone', async () => {
    const api = createApi([
      owner,
      { Id: 'plain', Name: '/plain', HostConfig: {} },
      { Id: 'nulls', Name: '/nulls', HostConfig: { VolumesFrom: null } },
    ]);
    const { calls, result } = await run(api);
    expect(result.failures).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('the previous and the new owner are not inspected as borrowers', async () => {
    const previous: Spec = { Id: OLD_ID, Name: '/vpn-old', HostConfig: {} };
    const api = createApi([owner, previous]);
    await run(api);
    const inspected = api.getContainer.mock.calls.map((call) => call[0]);
    expect(inspected).toEqual(['vpn']);
  });

  test('a borrower listed before the container it borrows through is still found', async () => {
    const api = createApi([
      owner,
      { Id: 'leaf', Name: '/leaf', HostConfig: { NetworkMode: 'container:mid' } },
      { Id: 'mid', Name: '/mid', HostConfig: { NetworkMode: 'container:deep' } },
      { Id: 'deep', Name: '/deep', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
    ]);
    const { calls, result } = await run(api);
    expect(result.failures).toEqual([]);
    expect(calls).toEqual([
      ['/deep', { NetworkMode: `container:${NEW_ID}` }],
      ['/mid', { NetworkMode: 'container:new-deep' }],
      ['/leaf', { NetworkMode: 'container:new-mid' }],
    ]);
  });
});

describe('references to containers that were not replaced', () => {
  test('keeps a volumes_from entry for a live unrelated container as written', async () => {
    const api = createApi([
      owner,
      { Id: OTHER_ID, Name: '/data', HostConfig: {} },
      {
        Id: 'd1',
        Name: '/app',
        HostConfig: { VolumesFrom: [`${OLD_ID}:ro`, `${OTHER_ID}:rw`, 'data'] },
      },
    ]);
    const { calls } = await run(api);
    expect(calls).toEqual([['/app', { VolumesFrom: [`${NEW_ID}:ro`, `${OTHER_ID}:rw`, 'data'] }]]);
  });
});

describe('container names without a leading slash', () => {
  test('only a leading slash is stripped when matching and when naming the borrower', async () => {
    const api = createApi([
      owner,
      { Id: 'web', Name: 'ns/web', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
      { Id: 'cli', Name: '/cli', HostConfig: { VolumesFrom: ['ns/web'] } },
    ]);
    const { calls, log } = await run(api);
    expect(calls.map(([name]) => name)).toEqual(['ns/web', '/cli']);
    expect(log.info).toHaveBeenCalledWith(
      'Recreate ns/web so it follows the replaced container vpn',
    );
  });
});

describe('failures', () => {
  test('skips a borrower whose dependency failed and reports both', async () => {
    const api = createApi([
      owner,
      { Id: 'mid', Name: '/mid', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
      { Id: 'leaf', Name: '/leaf', HostConfig: { NetworkMode: 'container:mid' } },
    ]);
    const log = { info: vi.fn(), warn: vi.fn() };
    const recreateDependent = vi.fn(async () => {
      throw new Error('create failed');
    });
    const result = await recreateSharedNamespaceDependents({
      dockerApi: api,
      previousContainerId: OLD_ID,
      containerName: 'vpn',
      logContainer: log,
      recreateDependent,
    });
    expect(recreateDependent).toHaveBeenCalledTimes(1);
    expect(result.failures).toEqual([
      'Unable to recreate mid (create failed)',
      'Skipped leaf because a container it shares a namespace or volumes with could not be recreated',
    ]);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  test('reports containers in a reference cycle as skipped', async () => {
    const api = createApi([
      owner,
      {
        Id: 'a',
        Name: '/a',
        HostConfig: { NetworkMode: `container:${OLD_ID}`, VolumesFrom: ['b'] },
      },
      { Id: 'b', Name: '/b', HostConfig: { VolumesFrom: ['a'] } },
    ]);
    const { calls, result } = await run(api);
    expect(calls).toEqual([]);
    expect(result.failures).toEqual([
      'Skipped containers with circular namespace or volume references',
    ]);
  });

  test('a lookup failure is reported and nothing is recreated', async () => {
    const api = createApi([owner]);
    api.listContainers.mockRejectedValue(new Error('daemon unreachable'));
    const { calls, result } = await run(api);
    expect(calls).toEqual([]);
    expect(result.unchecked).toEqual([
      'Unable to look for containers sharing the namespace of vpn (daemon unreachable)',
    ]);
  });
});

describe('container lookup', () => {
  test('lists stopped containers too, since a stopped borrower also holds the old id', async () => {
    const api = createApi([owner]);
    await run(api);
    expect(api.listContainers).toHaveBeenCalledWith({ all: true });
  });

  test('a reference equal to a short container id follows that container', async () => {
    const api = createApi([
      owner,
      { Id: 'web1', Name: '/web', HostConfig: { NetworkMode: `container:${OLD_ID}` } },
      { Id: 'cli1', Name: '/cli', HostConfig: { VolumesFrom: ['web1:ro'] } },
    ]);
    const { calls } = await run(api);
    expect(calls.map(([name]) => name)).toEqual(['/web', '/cli']);
    expect(calls[1]).toEqual(['/cli', { VolumesFrom: ['new-web1:ro'] }]);
  });
});
