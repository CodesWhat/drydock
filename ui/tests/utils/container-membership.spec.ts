import {
  createNetworkResolver,
  getContainerNetworks,
  getContainerStack,
} from '@/utils/container-membership';

const base = { id: 'a', identityKey: '::local::web', name: 'web' };

describe('getContainerStack', () => {
  it('prefers dd.group, then the compose project, then the swarm namespace', () => {
    const labels = {
      'dd.group': 'group',
      'com.docker.compose.project': 'compose',
      'com.docker.stack.namespace': 'swarm',
    };
    expect(getContainerStack({ ...base, labels })).toBe('group');
    const { 'dd.group': _group, ...noGroup } = labels;
    expect(getContainerStack({ ...base, labels: noGroup })).toBe('compose');
    expect(getContainerStack({ ...base, labels: { 'com.docker.stack.namespace': 'swarm' } })).toBe(
      'swarm',
    );
  });

  it('returns an empty string without a stack label', () => {
    expect(getContainerStack({ ...base, labels: { role: 'web' } })).toBe('');
    expect(getContainerStack(base)).toBe('');
  });

  it('matches the server rule: an empty higher label does not fall through', () => {
    expect(
      getContainerStack({
        ...base,
        labels: { 'dd.group': '', 'com.docker.compose.project': 'compose' },
      }),
    ).toBe('');
  });

  it('lets a manual group override the labels', () => {
    expect(
      getContainerStack({ ...base, labels: { 'dd.group': 'group' } }, { '::local::web': 'manual' }),
    ).toBe('manual');
  });
});

describe('getContainerNetworks', () => {
  it('dedupes, drops empty names and sorts', () => {
    expect(getContainerNetworks({ details: { networks: ['b', 'a', 'b', ''] } })).toEqual([
      'a',
      'b',
    ]);
  });

  it('keeps "not reported" apart from "no network"', () => {
    expect(getContainerNetworks({ details: {} })).toBeUndefined();
    expect(getContainerNetworks({})).toBeUndefined();
    expect(getContainerNetworks({ details: { networks: [] } })).toEqual([]);
  });
});

describe('the none network', () => {
  it('counts as no network', () => {
    expect(getContainerNetworks({ details: { networks: ['none'] } })).toEqual([]);
    expect(getContainerNetworks({ details: { networks: ['none', 'front'] } })).toEqual(['front']);
  });
});

describe('createNetworkResolver', () => {
  const item = (name: string, details: Record<string, unknown>, extra = {}) => ({
    id: `${name}-0123456789abcdef`,
    identityKey: `::local::${name}`,
    name,
    watcher: 'local',
    details,
    ...extra,
  });
  const vpn = item('vpn', { networks: ['tunnel'] });

  it('gives a container its own networks', () => {
    expect(createNetworkResolver([vpn])(vpn)).toEqual({ networks: ['tunnel'] });
  });

  it.each([
    ['the full id', 'vpn-0123456789abcdef'],
    ['a short id', 'vpn-01234567'],
    ['the name', 'vpn'],
  ])('finds the owner of a shared network by %s', (_how, networkParent) => {
    const child = item('torrent', { networks: [], networkParent });
    expect(createNetworkResolver([vpn, child])(child)).toEqual({
      parent: vpn,
      networks: ['tunnel'],
    });
  });

  it('matches the Docker name when a display name hides it', () => {
    const renamed = item('vpn', { networks: ['tunnel'] }, { name: 'My VPN' });
    const child = item('torrent', { networkParent: 'vpn' });
    expect(createNetworkResolver([renamed])(child).parent).toBe(renamed);
  });

  it('ignores a display name that matches another container’s Docker name', () => {
    const duplicate = item('other', { networks: ['other'] }, { name: 'vpn' });
    const renamed = item('vpn', { networks: ['tunnel'] }, { name: 'My VPN' });
    const child = item('torrent', { networkParent: 'vpn' });
    expect(createNetworkResolver([duplicate, renamed])(child).parent).toBe(renamed);
    expect(createNetworkResolver([duplicate])(child)).toEqual({ missing: true, networks: [] });
  });

  it('uses the reported name as a fallback when the Docker name is unavailable', () => {
    const unnamedIdentity = item(
      'vpn',
      { networks: ['tunnel'] },
      { identityKey: 'legacy-id', watcher: undefined },
    );
    const child = item('torrent', { networkParent: 'vpn' }, { watcher: undefined });
    expect(createNetworkResolver([unnamedIdentity])(child).parent).toBe(unnamedIdentity);
  });

  it('follows a chain to the container that owns the namespace', () => {
    const middle = item('middle', { networks: [], networkParent: 'vpn' });
    const child = item('leaf', { networks: [], networkParent: 'middle' });
    expect(createNetworkResolver([vpn, middle, child])(child).parent).toBe(vpn);
  });

  it('reports an owner that is gone, ignoring other hosts and watchers', () => {
    const elsewhere = [
      item('vpn', { networks: ['tunnel'] }, { agent: 'attic' }),
      item('vpn', { networks: ['tunnel'] }, { watcher: 'other' }),
    ];
    const child = item('torrent', { networks: [], networkParent: 'vpn' });
    expect(createNetworkResolver(elsewhere)(child)).toEqual({ missing: true, networks: [] });
  });

  it('does not loop on containers that point at each other', () => {
    const a = item('a', { networks: [], networkParent: 'b' });
    const b = item('b', { networks: [], networkParent: 'a' });
    expect(createNetworkResolver([a, b])(a)).toEqual({ missing: true, networks: [] });
  });
});
