import { resolveExplicitComposeMacAddresses } from './ComposeMacIntent.js';

const MAC_A = '02:42:ac:11:00:aa';
const MAC_B = '02:42:ac:11:00:bb';

function resolve(overrides = {}) {
  return resolveExplicitComposeMacAddresses({
    composeDocuments: [],
    service: 'web',
    project: 'stack',
    runtimeNetworkNames: ['stack_front', 'stack_back'],
    primaryNetworkName: 'stack_back',
    ...overrides,
  });
}

const serviceMac = (value: unknown) => [{ services: { web: { mac_address: value } } }];
const networkMac = (value: unknown) => [
  { services: { web: { networks: { front: { mac_address: value } } } } },
];

describe('ComposeMacIntent mutants', () => {
  describe('literal MAC validation', () => {
    test.each([
      ['a trailing octet', `${MAC_A}:ff`],
      ['a leading prefix', `x${MAC_A}`],
      ['a leading octet', `ff:${MAC_A}`],
      ['non-hex digits', '02:42:ac:11:00:zz'],
      ['a short address', '02:42:ac:11:00'],
      ['no separators', '024200000000'],
      ['an interpolation', '${MAC}'],
    ])('rejects %s and warns', (_label, value) => {
      const warn = vi.fn();
      const result = resolve({ composeDocuments: serviceMac(value), warn });
      expect(result).toStrictEqual({});
      expect(warn).toHaveBeenCalledTimes(1);
    });

    test('accepts dash separators and uppercase, normalizing to lowercase colons', () => {
      expect(resolve({ composeDocuments: serviceMac('02-42-AC-11-00-AA') })).toStrictEqual({
        stack_back: MAC_A,
      });
    });

    test('trims surrounding whitespace before validating', () => {
      const warn = vi.fn();
      expect(resolve({ composeDocuments: serviceMac(`  ${MAC_A}\t`), warn })).toStrictEqual({
        stack_back: MAC_A,
      });
      expect(warn).not.toHaveBeenCalled();
    });

    test('ignores a non-string value without warning', () => {
      const warn = vi.fn();
      expect(resolve({ composeDocuments: serviceMac(42), warn })).toStrictEqual({});
      expect(warn).not.toHaveBeenCalled();
    });

    test('an invalid MAC does not throw when no warn callback is given', () => {
      expect(() => resolve({ composeDocuments: serviceMac('${MAC}') })).not.toThrow();
    });
  });

  describe('warning messages', () => {
    test('a service-level interpolation names the service and the trimmed value', () => {
      const warn = vi.fn();
      resolve({ composeDocuments: serviceMac('  ${MAC}  '), warn });
      expect(warn).toHaveBeenCalledWith(
        'Ignore service web mac_address "${MAC}" because it is not a literal MAC address ' +
          '(interpolated values cannot be resolved from the running container)',
      );
    });

    test('a network-level interpolation names the network and the service', () => {
      const warn = vi.fn();
      resolve({ composeDocuments: networkMac('${MAC}'), warn });
      expect(warn).toHaveBeenCalledWith(
        'Ignore network front of web mac_address "${MAC}" because it is not a literal MAC address ' +
          '(interpolated values cannot be resolved from the running container)',
      );
    });

    test('a MAC on a network the container is not attached to warns', () => {
      const warn = vi.fn();
      const result = resolve({
        composeDocuments: networkMac(MAC_A),
        runtimeNetworkNames: ['stack_back'],
        warn,
      });
      expect(result).toStrictEqual({});
      expect(warn).toHaveBeenCalledWith(
        'Ignore mac_address for network front of web because it does not match a network of the running container',
      );
    });
  });

  describe('override order across compose files', () => {
    test('a later file without a service mac_address keeps the earlier one', () => {
      const result = resolve({
        composeDocuments: [
          { services: { web: { mac_address: MAC_A } } },
          { services: { web: { image: 'web:2' } } },
        ],
      });
      expect(result).toStrictEqual({ stack_back: MAC_A });
    });

    test('a later invalid service mac_address clears the earlier one', () => {
      const result = resolve({
        composeDocuments: [
          { services: { web: { mac_address: MAC_A } } },
          { services: { web: { mac_address: '${MAC}' } } },
        ],
      });
      expect(result).toStrictEqual({});
    });

    test('an invalid network MAC leaves no entry and removes an earlier valid one', () => {
      const bad = resolve({ composeDocuments: networkMac('${MAC}') });
      expect(bad).toStrictEqual({});
      expect(Object.keys(bad)).toStrictEqual([]);

      const cleared = resolve({
        composeDocuments: [...networkMac(MAC_A), ...networkMac('${MAC}')],
      });
      expect(cleared).toStrictEqual({});
    });

    test('an invalid network MAC does not suppress the service-level MAC', () => {
      const result = resolve({
        composeDocuments: [
          {
            services: {
              web: { mac_address: MAC_A, networks: { front: { mac_address: '${MAC}' } } },
            },
          },
        ],
      });
      expect(result).toStrictEqual({ stack_back: MAC_A });
    });

    test('a per-network MAC takes precedence over the service-level one', () => {
      const result = resolve({
        composeDocuments: [
          {
            services: {
              web: { mac_address: MAC_A, networks: { front: { mac_address: MAC_B } } },
            },
          },
        ],
      });
      expect(result).toStrictEqual({ stack_front: MAC_B });
    });
  });

  describe('runtime network resolution', () => {
    test('without a project a default network is not guessed', () => {
      const result = resolve({
        project: undefined,
        runtimeNetworkNames: ['undefined_front', 'front'],
        composeDocuments: networkMac(MAC_A),
      });
      expect(result).toStrictEqual({});
    });

    test('an explicit name containing an interpolation is skipped', () => {
      const result = resolve({
        runtimeNetworkNames: ['${NET}', 'stack_front'],
        composeDocuments: [{ networks: { front: { name: '${NET}' } } }, ...networkMac(MAC_A)],
      });
      expect(result).toStrictEqual({});
    });

    test('an external network resolves to its bare key', () => {
      const result = resolve({
        runtimeNetworkNames: ['front', 'stack_front'],
        composeDocuments: [{ networks: { front: { external: true } } }, ...networkMac(MAC_A)],
      });
      expect(result).toStrictEqual({ front: MAC_A });
    });

    test('external: false falls back to the project-prefixed name', () => {
      const result = resolve({
        runtimeNetworkNames: ['front', 'stack_front'],
        composeDocuments: [{ networks: { front: { external: false } } }, ...networkMac(MAC_A)],
      });
      expect(result).toStrictEqual({ stack_front: MAC_A });
    });
  });
});
