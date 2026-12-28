import { type GpuContainerCandidate, matchGpuContainers } from './match.js';

const UUID = 'GPU-3a23c669-1f69-c64e-cf85-44e9b07e7a2a';

function device(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    vendor: 'NVIDIA' as const,
    index: 0,
    uuid: null,
    watcher: 'local',
    agent: null as string | null,
    holders: null as Array<{ containerId: string; bytes: number }> | null,
    stale: false,
    ...extra,
  };
}

function box(
  name: string,
  gpus: GpuContainerCandidate['gpus'],
  extra: Partial<GpuContainerCandidate> = {},
): GpuContainerCandidate {
  return { id: `id-${name}`, name, watcher: 'local', status: 'running', gpus, ...extra };
}

function names(
  devices: ReturnType<typeof device>[],
  containers: GpuContainerCandidate[],
): Record<string, string[]> {
  return Object.fromEntries(
    [...run(devices, containers).byGpu].map(([id, list]) => [
      id,
      list.map((container) => container.name),
    ]),
  );
}

function run(
  devices: ReturnType<typeof device>[],
  containers: GpuContainerCandidate[],
  sources = devices.map(({ watcher, agent }) => ({ watcher, agent })),
) {
  return matchGpuContainers({ gpus: devices, containers, sources });
}

const two = [device('a'), device('b', { index: 1, uuid: UUID.toUpperCase() })];

describe('matchGpuContainers', () => {
  test.each([
    [{ vendor: 'NVIDIA', by: 'all' }, ['a', 'b']],
    [{ vendor: 'NVIDIA', by: 'index', value: '1' }, ['b']],
    [{ vendor: 'NVIDIA', by: 'index', value: '7' }, []],
    [{ vendor: 'NVIDIA', by: 'uuid', value: UUID.slice(4).toLowerCase() }, ['b']],
    [{ vendor: 'NVIDIA', by: 'uuid', value: `GPU-${'0'.repeat(32)}` }, []],
    [{ vendor: 'NVIDIA', by: 'count', value: '1' }, ['a']],
    [{ vendor: 'NVIDIA', by: 'count', value: '4' }, ['a', 'b']],
    [{ vendor: 'NVIDIA', by: 'unknown' }, []],
    [{ vendor: 'AMD', by: 'all' }, []],
  ] as const)('matches %j', (assignment, expected) => {
    const matched = names(two, [box('app', [assignment])]);
    expect(Object.keys(matched).filter((id) => matched[id].length > 0)).toEqual(expected);
  });

  test('resolves unknown on a host with exactly one card of that vendor', () => {
    const devices = [device('n'), device('m', { vendor: 'AMD' })];
    expect(names(devices, [box('app', [{ vendor: 'NVIDIA', by: 'unknown' }])])).toEqual({
      n: ['app'],
      m: [],
    });
  });

  test('never matches across hosts', () => {
    const devices = [device('here'), device('there', { agent: 'edge' })];
    const containers = [
      box('local', [{ vendor: 'NVIDIA', by: 'unknown' }]),
      box('remote', [{ vendor: 'NVIDIA', by: 'all' }], { agent: 'edge' }),
      box('other', [{ vendor: 'NVIDIA', by: 'all' }], { watcher: 'second' }),
    ];
    expect(names(devices, containers)).toEqual({ here: ['local'], there: ['remote'] });
  });

  test('lists each container once, by name, and only while it holds the card', () => {
    const all = [{ vendor: 'NVIDIA', by: 'all' }] as const;
    const containers = [
      box('zeta', [...all, { vendor: 'NVIDIA', by: 'index', value: '0' }]),
      box('alpha', [...all], { status: 'paused' }),
      box('beta', [...all], { status: undefined }),
      box('stopped', [...all], { status: 'exited' }),
      box('made', [...all], { status: 'created' }),
      box('plain', undefined),
    ];
    expect(names([device('a')], containers)).toEqual({ a: ['alpha', 'beta', 'zeta'] });
  });
});

const FULL = `0123456789ab${'c'.repeat(52)}`;
const TWIN = `0123456789ab${'d'.repeat(52)}`;
const OTHER = 'e'.repeat(64);

describe('memory held per container', () => {
  const holding = (holders: Array<{ containerId: string; bytes: number }>, extra = {}) =>
    device('a', { holders, ...extra });
  const given = [{ vendor: 'NVIDIA', by: 'all' }] as const;

  test('lists holders biggest first, then the rest by name', () => {
    const containers = [
      box('idle', [...given], { id: OTHER }),
      box('small', [...given], { id: TWIN }),
      box('big', undefined, { id: FULL }),
    ];
    const gpu = holding([
      { containerId: FULL, bytes: 900 },
      { containerId: TWIN, bytes: 100 },
    ]);
    expect(run([gpu], containers).byGpu.get('a')).toEqual([
      { id: FULL, name: 'big', memoryBytes: 900 },
      { id: TWIN, name: 'small', memoryBytes: 100 },
      { id: OTHER, name: 'idle' },
    ]);
  });

  test('matches a short ID only when one container on the host has it', () => {
    const gpu = holding([{ containerId: '0123456789ab', bytes: 5 }]);
    expect(run([gpu], [box('one', undefined, { id: FULL })]).byGpu.get('a')).toEqual([
      { id: FULL, name: 'one', memoryBytes: 5 },
    ]);
    const twins = [box('one', undefined, { id: FULL }), box('two', undefined, { id: TWIN })];
    expect(run([gpu], twins).byGpu.get('a')).toEqual([]);
  });

  test('never matches a holder to a container on another host or by a partial full ID', () => {
    const gpu = holding([{ containerId: FULL, bytes: 5 }]);
    const elsewhere = box('there', undefined, { id: FULL, agent: 'edge' });
    const near = box('near', undefined, { id: TWIN });
    expect(run([gpu], [elsewhere, near]).byGpu.get('a')).toEqual([]);
  });

  test('adds two short and full holder rows of one container', () => {
    const gpu = holding([
      { containerId: FULL, bytes: 5 },
      { containerId: '0123456789ab', bytes: 7 },
    ]);
    expect(run([gpu], [box('one', undefined, { id: FULL })]).byGpu.get('a')).toEqual([
      { id: FULL, name: 'one', memoryBytes: 12 },
    ]);
  });

  test('ignores the holders of a stale card', () => {
    const gpu = holding([{ containerId: FULL, bytes: 5 }], { stale: true });
    expect(run([gpu], [box('one', undefined, { id: FULL })]).byGpu.get('a')).toEqual([]);
  });
});

describe('why a GPU container is not matched', () => {
  const two = [device('a'), device('b', { index: 1 })];
  const reasons = (containers: GpuContainerCandidate[], devices = two, sources?) =>
    run(devices, containers, sources).unmatched.map(({ name, reason }) => [name, reason]);

  test('says when no source covers the host', () => {
    const remote = box('remote', [{ vendor: 'NVIDIA', by: 'all' }], { agent: 'edge' });
    expect(run(two, [remote]).unmatched).toEqual([
      { id: 'id-remote', name: 'remote', watcher: 'local', agent: 'edge', reason: 'no-source' },
    ]);
    expect(reasons([box('any', [{ vendor: 'NVIDIA', by: 'all' }])], [], [])).toEqual([
      ['any', 'no-source'],
    ]);
  });

  test('treats a container with no known status as running', () => {
    const container = box('quiet', [{ vendor: 'NVIDIA', by: 'unknown' }], { status: undefined });
    expect(reasons([container])).toEqual([['quiet', 'unidentified']]);
  });

  test('says when the assignment does not identify a card', () => {
    expect(reasons([box('vague', [{ vendor: 'NVIDIA', by: 'unknown' }])])).toEqual([
      ['vague', 'unidentified'],
    ]);
  });

  test('says when the exporter does not report the card', () => {
    const containers = [
      box('gone', [{ vendor: 'NVIDIA', by: 'index', value: '5' }]),
      box('other-vendor', [{ vendor: 'AMD', by: 'unknown' }]),
    ];
    expect(reasons(containers)).toEqual([
      ['gone', 'not-reported'],
      ['other-vendor', 'not-reported'],
    ]);
    expect(reasons([box('early', [{ vendor: 'NVIDIA', by: 'all' }])], [], [two[0]])).toEqual([
      ['early', 'not-reported'],
    ]);
  });

  test('leaves out matched, stopped and GPU-less containers', () => {
    const containers = [
      box('fine', [{ vendor: 'NVIDIA', by: 'all' }]),
      box('stopped', [{ vendor: 'NVIDIA', by: 'index', value: '5' }], { status: 'exited' }),
      box('plain', undefined),
    ];
    expect(reasons(containers)).toEqual([]);
  });
});
