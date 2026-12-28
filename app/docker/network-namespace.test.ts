import { getNetworkNamespaceReference } from './network-namespace.js';

test('reads the borrowed container from a container network mode', () => {
  expect(getNetworkNamespaceReference('container:abc123')).toBe('abc123');
  expect(getNetworkNamespaceReference('container:vpn')).toBe('vpn');
});

test('ignores every other network mode', () => {
  for (const mode of ['bridge', 'host', 'none', 'default', 'container:', '', undefined, 7]) {
    expect(getNetworkNamespaceReference(mode)).toBeUndefined();
  }
});
