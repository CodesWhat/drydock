import { docker, registerCommonDockerBeforeEach } from './Docker.test.helpers.js';

registerCommonDockerBeforeEach();

function spec(overrides = {}) {
  return {
    Name: '/web',
    Id: 'abcdef1234567890abcdef',
    Config: { Image: 'img:1', Labels: { keep: 'me' } },
    HostConfig: { NetworkMode: 'bridge' },
    NetworkSettings: { Networks: { bridge: {} } },
    Mounts: [],
    ...overrides,
  };
}

const volume = (Name, Destination, extra = {}) => ({ Type: 'volume', Name, Destination, ...extra });

describe('cloneContainer runtime provenance labels', () => {
  const originLabel = 'dd.runtime.entrypoint.origin';

  test('plain clones carry the container labels untouched', () => {
    const clone = docker.cloneContainer(spec(), 'img:2', { logContainer: { warn: vi.fn() } });
    expect(clone.Labels).toEqual({ keep: 'me' });
    expect(docker.cloneContainer(spec(), 'img:2').Labels).toEqual({ keep: 'me' });
  });

  test.each([
    ['source image config', { sourceImageConfig: {} }],
    ['target image config', { targetImageConfig: {} }],
    ['field origins', { runtimeFieldOrigins: {} }],
  ])('any one of %s turns provenance labels on', (_name, options) => {
    const clone = docker.cloneContainer(spec(), 'img:2', options);
    expect(clone.Labels).toMatchObject({ keep: 'me', [originLabel]: 'inherited' });
  });
});

describe('cloneContainer MAC address', () => {
  test('a root MAC that was never set is not sent to the daemon', () => {
    const clone = docker.cloneContainer(
      spec({ Config: { Image: 'img:1', MacAddress: '' } }),
      'img:2',
    );
    expect('MacAddress' in clone).toBe(false);
  });

  test('a configured root MAC is kept as the back-compat carrier', () => {
    const clone = docker.cloneContainer(
      spec({ Config: { Image: 'img:1', MacAddress: '02:42:ac:11:00:02' } }),
      'img:2',
    );
    expect(clone.MacAddress).toBe('02:42:ac:11:00:02');
  });
});

describe('anonymous volume carry-over', () => {
  const imageVolumes = (...paths: string[]) => ({
    Image: 'img:1',
    Volumes: Object.fromEntries(paths.map((p) => [p, {}])),
  });

  test('an image volume with no explicit mount is re-bound by name', () => {
    const clone = docker.cloneContainer(
      spec({
        Config: imageVolumes('/data/'),
        Mounts: [volume('anon1', '/data'), volume('anon2', '/ro', { RW: false })],
      }),
      'img:2',
    );
    expect(clone.HostConfig.Binds).toEqual(['anon1:/data']);

    const readOnly = docker.cloneContainer(
      spec({
        Config: imageVolumes('/ro'),
        Mounts: [volume('anon2', '/ro', { RW: false })],
      }),
      'img:2',
    );
    expect(readOnly.HostConfig.Binds).toEqual(['anon2:/ro:ro']);
  });

  test('existing binds are kept and the new ones are appended', () => {
    const clone = docker.cloneContainer(
      spec({
        Config: imageVolumes('/data'),
        HostConfig: { Binds: ['/host:/other'] },
        Mounts: [volume('anon1', '/data')],
      }),
      'img:2',
    );
    expect(clone.HostConfig.Binds).toEqual(['/host:/other', 'anon1:/data']);
  });

  test('a destination that an explicit bind covers is left alone', () => {
    const clone = docker.cloneContainer(
      spec({
        Config: imageVolumes('/data'),
        HostConfig: { Binds: ['named:/data/'] },
        Mounts: [volume('named', '/data')],
      }),
      'img:2',
    );
    expect(clone.HostConfig.Binds).toEqual(['named:/data/']);
  });

  test('only volume mounts with a name and a destination count', () => {
    const clone = docker.cloneContainer(
      spec({
        Config: imageVolumes('/a', '/b', '/c', '/d', '/e', ''),
        Mounts: [
          null,
          { Type: 'bind', Name: 'not-a-volume', Destination: '/a' },
          { Type: 'bind', Source: '/host', Destination: '/b' },
          { Type: 'volume', Destination: '/c' },
          { Type: 'volume', Name: '', Destination: '/d' },
          { Type: 'volume', Name: 'nodest' },
          { Type: 'volume', Name: 'empty-dest', Destination: '' },
          volume('real', '/e'),
        ],
      }),
      'img:2',
    );
    expect(clone.HostConfig.Binds).toEqual(['real:/e']);
  });

  test('a container with no inspected mounts is cloned untouched', () => {
    const source = spec({ Mounts: undefined, Config: imageVolumes('/data') });
    const clone = docker.cloneContainer(source, 'img:2');
    expect(clone.HostConfig).toBe(source.HostConfig);
  });

  test('a volume mount without a source is pinned to the volume the container has', () => {
    const mounts = [
      null,
      { Type: 'volume', Target: '/data' },
      { Type: 'volume', Target: '/other', Source: 'explicit' },
      { Type: 'tmpfs', Target: '/scratch' },
      { Type: 'volume', Target: '/missing' },
    ];
    const clone = docker.cloneContainer(
      spec({
        HostConfig: { Mounts: mounts },
        Mounts: [volume('anon1', '/data'), volume('other-vol', '/other'), volume('s', '/scratch')],
      }),
      'img:2',
    );
    expect(clone.HostConfig.Mounts).toEqual([
      null,
      { Type: 'volume', Target: '/data', Source: 'anon1' },
      { Type: 'volume', Target: '/other', Source: 'explicit' },
      { Type: 'tmpfs', Target: '/scratch' },
      { Type: 'volume', Target: '/missing' },
    ]);
    expect(clone.HostConfig.Mounts[2]).toBe(mounts[2]);
    expect(clone.HostConfig.Mounts[3]).toBe(mounts[3]);
  });

  test('mounts that need no pinning leave the host config as it was', () => {
    const source = spec({
      HostConfig: { Mounts: [{ Type: 'volume', Target: '/data', Source: 'v' }] },
      Mounts: [volume('v', '/data')],
    });
    const clone = docker.cloneContainer(source, 'img:2');
    expect(clone.HostConfig).toBe(source.HostConfig);
    const noMatch = spec({
      HostConfig: { Mounts: [{ Type: 'volume', Target: '/data' }] },
      Mounts: [volume('v', '/elsewhere')],
    });
    expect(docker.cloneContainer(noMatch, 'img:2').HostConfig).toBe(noMatch.HostConfig);
  });

  test('a mount whose target is listed twice is pinned once per entry', () => {
    const clone = docker.cloneContainer(
      spec({
        Config: imageVolumes('/data'),
        HostConfig: { Mounts: [{ Type: 'volume', Target: '/data/' }] },
        Mounts: [volume('anon1', '/data')],
      }),
      'img:2',
    );
    expect(clone.HostConfig.Mounts).toEqual([
      { Type: 'volume', Target: '/data/', Source: 'anon1' },
    ]);
    expect(clone.HostConfig.Binds).toBeUndefined();
  });
});

describe('cloneContainer supplementary groups', () => {
  test('the replacement keeps HostConfig.GroupAdd, which the hardened image needs for the socket', () => {
    const source = spec({
      HostConfig: { NetworkMode: 'bridge', GroupAdd: ['998', 'docker'] },
    });
    const clone = docker.cloneContainer(source, 'img:2');
    expect(clone.HostConfig.GroupAdd).toEqual(['998', 'docker']);
  });

  test('GroupAdd survives the default-runtime and anonymous-volume host config rewrites', () => {
    const source = spec({
      Config: { Image: 'img:1', Volumes: { '/data/': {} } },
      HostConfig: { NetworkMode: 'bridge', GroupAdd: ['998'], Runtime: 'runc' },
      Mounts: [volume('anon1', '/data')],
    });
    const clone = docker.cloneContainer(source, 'img:2', { defaultRuntime: 'runc' });
    expect(clone.HostConfig.GroupAdd).toEqual(['998']);
    expect(clone.HostConfig.Binds).toEqual(['anon1:/data']);
    expect(clone.HostConfig).not.toHaveProperty('Runtime');
  });
});
