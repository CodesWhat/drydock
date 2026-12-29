import {
  probeSelfContainerIdentity,
  resolveSelfContainerIdentity,
} from './SelfContainerIdentity.js';

vi.mock('node:os', () => ({ hostname: () => 'kernel-host' }));

function createDockerApi(containers, inspections = {}) {
  return {
    listContainers: vi.fn().mockResolvedValue(containers),
    getContainer: vi.fn((id) => ({
      inspect: vi.fn().mockResolvedValue(inspections[id]),
    })),
  };
}

describe('resolveSelfContainerIdentity', () => {
  test('uses the kernel hostname instead of a mutable HOSTNAME environment value', async () => {
    const originalHostname = process.env.HOSTNAME;
    process.env.HOSTNAME = 'peer-host';
    const dockerApi = createDockerApi([{ Id: 'current-id' }, { Id: 'peer-id' }], {
      'current-id': {
        Id: 'current-id',
        Name: '/drydock-current',
        Config: { Hostname: 'kernel-host' },
      },
      'peer-id': {
        Id: 'peer-id',
        Name: '/drydock-peer',
        Config: { Hostname: 'peer-host' },
      },
    });

    try {
      await expect(resolveSelfContainerIdentity(dockerApi)).resolves.toEqual({
        id: 'current-id',
        name: 'drydock-current',
      });
    } finally {
      process.env.HOSTNAME = originalHostname;
    }
  });

  test('resolves a custom runtime hostname from inspected Docker evidence, not a peer name', async () => {
    const dockerApi = createDockerApi(
      [
        { Id: 'aaaaaaaaaaaa1111', Names: ['/drydock-main'] },
        { Id: 'bbbbbbbbbbbb2222', Names: ['/app-host'] },
      ],
      {
        aaaaaaaaaaaa1111: {
          Id: 'aaaaaaaaaaaa1111',
          Name: '/drydock-main',
          Config: { Hostname: 'app-host' },
        },
        bbbbbbbbbbbb2222: {
          Id: 'bbbbbbbbbbbb2222',
          Name: '/app-host',
          Config: { Hostname: 'bbbbbbbbbbbb' },
        },
      },
    );

    await expect(resolveSelfContainerIdentity(dockerApi, 'app-host')).resolves.toEqual({
      id: 'aaaaaaaaaaaa1111',
      name: 'drydock-main',
    });
  });

  test.each([
    ['cccccccccccc', 'cccccccccccc3333'],
    ['cccccccccccc3333', 'cccccccccccc3333'],
  ])('resolves exact and short Docker ids (%s)', async (hostname, id) => {
    const dockerApi = createDockerApi([{ Id: id, Names: ['/drydock-main'] }]);

    await expect(resolveSelfContainerIdentity(dockerApi, hostname)).resolves.toEqual({
      id,
      name: 'drydock-main',
    });
  });

  test('falls back to the inspected hostname when the id-shaped hostname matches no container id', async () => {
    const dockerApi = createDockerApi(
      [
        { Id: 'aaaaaaaaaaaa1111', Names: ['/drydock-main'] },
        { Id: 'bbbbbbbbbbbb2222', Names: ['/other'] },
      ],
      {
        aaaaaaaaaaaa1111: {
          Id: 'aaaaaaaaaaaa1111',
          Name: '/drydock-main',
          Config: { Hostname: 'deadbeef0123' },
        },
        bbbbbbbbbbbb2222: {
          Id: 'bbbbbbbbbbbb2222',
          Name: '/other',
          Config: { Hostname: 'bbbbbbbbbbbb' },
        },
      },
    );

    await expect(resolveSelfContainerIdentity(dockerApi, 'deadbeef0123')).resolves.toEqual({
      id: 'aaaaaaaaaaaa1111',
      name: 'drydock-main',
    });
  });

  test('fails closed when an id-shaped hostname matches no id and no inspected hostname', async () => {
    const dockerApi = createDockerApi([{ Id: 'aaaaaaaaaaaa1111' }], {
      aaaaaaaaaaaa1111: {
        Id: 'aaaaaaaaaaaa1111',
        Name: '/drydock-main',
        Config: { Hostname: 'other-host' },
      },
    });

    await expect(resolveSelfContainerIdentity(dockerApi, 'deadbeef0123')).resolves.toBeNull();
  });

  test('fails closed when an id-shaped hostname matches several inspected hostnames', async () => {
    const dockerApi = createDockerApi([{ Id: 'aaaaaaaaaaaa1111' }, { Id: 'bbbbbbbbbbbb2222' }], {
      aaaaaaaaaaaa1111: {
        Id: 'aaaaaaaaaaaa1111',
        Name: '/a',
        Config: { Hostname: 'deadbeef0123' },
      },
      bbbbbbbbbbbb2222: {
        Id: 'bbbbbbbbbbbb2222',
        Name: '/b',
        Config: { Hostname: 'deadbeef0123' },
      },
    });

    await expect(resolveSelfContainerIdentity(dockerApi, 'deadbeef0123')).resolves.toBeNull();
  });

  test('fails closed when an id-shaped hostname matches several container ids', async () => {
    const dockerApi = createDockerApi([{ Id: 'cccccccccccc1111' }, { Id: 'cccccccccccc2222' }]);

    await expect(resolveSelfContainerIdentity(dockerApi, 'cccccccccccc')).resolves.toBeNull();
  });

  test('fails closed when inspected hostname evidence is ambiguous', async () => {
    const dockerApi = createDockerApi(
      [
        { Id: 'aaaaaaaaaaaa1111', Names: ['/drydock-a'] },
        { Id: 'bbbbbbbbbbbb2222', Names: ['/drydock-b'] },
      ],
      {
        aaaaaaaaaaaa1111: {
          Id: 'aaaaaaaaaaaa1111',
          Name: '/drydock-a',
          Config: { Hostname: 'shared' },
        },
        bbbbbbbbbbbb2222: {
          Id: 'bbbbbbbbbbbb2222',
          Name: '/drydock-b',
          Config: { Hostname: 'shared' },
        },
      },
    );

    await expect(resolveSelfContainerIdentity(dockerApi, 'shared')).resolves.toBeNull();
  });

  test('fails closed when Docker runtime evidence is unavailable', async () => {
    const dockerApi = createDockerApi([]);
    dockerApi.listContainers.mockRejectedValue(new Error('socket unavailable'));

    await expect(resolveSelfContainerIdentity(dockerApi, 'drydock-main')).resolves.toBeNull();
    await expect(resolveSelfContainerIdentity(undefined, 'drydock-main')).resolves.toBeNull();
    await expect(resolveSelfContainerIdentity(dockerApi, undefined)).resolves.toBeNull();
  });

  test('fails closed for invalid or incomplete Docker identity evidence', async () => {
    const invalidHostnameApi = createDockerApi([]);
    await expect(resolveSelfContainerIdentity(invalidHostnameApi, 'bad/name')).resolves.toBeNull();

    await expect(
      resolveSelfContainerIdentity(
        createDockerApi([
          { Id: 'cccccccccccc1111', Names: ['/first'] },
          { Id: 'cccccccccccc2222', Names: ['/second'] },
        ]),
        'cccccccccccc',
      ),
    ).resolves.toBeNull();
    await expect(
      resolveSelfContainerIdentity(
        createDockerApi([{ Id: 'dddddddddddd1111', Names: [] }]),
        'dddddddddddd',
      ),
    ).resolves.toBeNull();
    await expect(
      resolveSelfContainerIdentity(createDockerApi([{ Id: undefined }]), 'custom-host'),
    ).resolves.toBeNull();

    const rejectedInspectApi = createDockerApi([{ Id: 'eeeeeeeeeeee1111' }]);
    rejectedInspectApi.getContainer = vi.fn(() => ({
      inspect: vi.fn().mockRejectedValue(new Error('inspect unavailable')),
    }));
    await expect(
      resolveSelfContainerIdentity(rejectedInspectApi, 'custom-host'),
    ).resolves.toBeNull();

    await expect(
      resolveSelfContainerIdentity(
        createDockerApi([{ Id: 'ffffffffffff1111' }], {
          ffffffffffff1111: { Id: 'ffffffffffff1111', Name: '/peer', Config: { Hostname: 'peer' } },
        }),
        'custom-host',
      ),
    ).resolves.toBeNull();
    await expect(
      resolveSelfContainerIdentity(
        createDockerApi([{ Id: '111111111111aaaa' }], {
          '111111111111aaaa': { Name: '/drydock', Config: { Hostname: 'custom-host' } },
        }),
        'custom-host',
      ),
    ).resolves.toBeNull();
    await expect(
      resolveSelfContainerIdentity(
        createDockerApi([{ Id: '222222222222aaaa' }], {
          '222222222222aaaa': { Id: '222222222222aaaa', Config: { Hostname: 'custom-host' } },
        }),
        'custom-host',
      ),
    ).resolves.toBeNull();
  });

  test('fails closed when Docker getContainer throws synchronously', async () => {
    const dockerApi = createDockerApi([{ Id: 'aaaaaaaaaaaa1111' }]);
    dockerApi.getContainer = vi.fn(() => {
      throw new Error('lookup unavailable');
    });

    await expect(resolveSelfContainerIdentity(dockerApi, 'custom-host')).resolves.toBeNull();
  });
});

describe('probeSelfContainerIdentity', () => {
  test('does not trust a custom hostname match on an unproven daemon', async () => {
    const dockerApi = createDockerApi([{ Id: 'aaaaaaaaaaaa1111' }], {
      aaaaaaaaaaaa1111: {
        Id: 'aaaaaaaaaaaa1111',
        Name: '/drydock-peer',
        Config: { Hostname: 'custom-host' },
      },
    });
    await expect(probeSelfContainerIdentity(dockerApi, 'custom-host')).resolves.toEqual({
      status: 'unknown',
    });
  });

  test.each(['custom-host', 'aaaaaaaaaaaa'])(
    'does not prove absence from a host-UTS container hostname mismatch (%s)',
    async (hostname) => {
      const dockerApi = createDockerApi([{ Id: 'cccccccccccc1111' }], {
        cccccccccccc1111: {
          Id: 'cccccccccccc1111',
          Name: '/drydock-current',
          Config: { Hostname: 'old-hostname' },
          HostConfig: { UTSMode: 'host' },
        },
      });
      await expect(probeSelfContainerIdentity(dockerApi, hostname)).resolves.toEqual({
        status: 'unknown',
      });
    },
  );

  test('reports absent only when a clean listing and inspection finds no matching hostname', async () => {
    const dockerApi = createDockerApi([{ Id: 'cccccccccccc1111' }], {
      cccccccccccc1111: { Id: 'cccccccccccc1111', Name: '/other', Config: { Hostname: 'other' } },
    });
    await expect(probeSelfContainerIdentity(dockerApi, 'custom-host')).resolves.toEqual({
      status: 'absent',
    });
    await expect(probeSelfContainerIdentity(createDockerApi([]), 'aaaaaaaaaaaa')).resolves.toEqual({
      status: 'absent',
    });
  });

  test('reports found for a unique container id prefix match', async () => {
    const dockerApi = createDockerApi([{ Id: 'aaaaaaaaaaaa1111', Names: ['/drydock'] }]);
    await expect(probeSelfContainerIdentity(dockerApi, 'aaaaaaaaaaaa')).resolves.toEqual({
      status: 'found',
      identity: { id: 'aaaaaaaaaaaa1111', name: 'drydock' },
    });
  });

  test.each([
    ['no api', undefined, 'custom-host'],
    ['an unusable hostname', createDockerApi([]), ''],
    [
      'a prefix match without a name',
      createDockerApi([{ Id: 'aaaaaaaaaaaa1111' }]),
      'aaaaaaaaaaaa',
    ],
    [
      'an ambiguous prefix',
      createDockerApi([
        { Id: 'aaaaaaaaaaaa1111', Names: ['/a'] },
        { Id: 'aaaaaaaaaaaa2222', Names: ['/b'] },
      ]),
      'aaaaaaaaaaaa',
    ],
  ])('reports unknown for %s', async (_d, dockerApi, hostname) => {
    await expect(probeSelfContainerIdentity(dockerApi as never, hostname)).resolves.toEqual({
      status: 'unknown',
    });
  });
});

describe('identity reads that never answer', () => {
  const stalled = () => new Promise<never>(() => {});

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test.each([
    ['listing', { listContainers: stalled, getContainer: vi.fn() }],
    [
      'inspect',
      {
        listContainers: vi.fn().mockResolvedValue([{ Id: 'aaaaaaaaaaaa1111' }]),
        getContainer: () => ({ inspect: stalled }),
      },
    ],
  ])('leaves the identity unknown after a stalled %s', async (_read, dockerApi) => {
    const probe = probeSelfContainerIdentity(dockerApi as never, 'custom-host');
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(probe).resolves.toEqual({ status: 'unknown' });
  });
});
