import { ref } from 'vue';
import { useFleetDimensions } from '@/composables/useFleetDimensions';
import { DEFAULTS } from '@/preferences/schema';
import { preferences } from '@/preferences/store';
import type { Container } from '@/types/container';

function container(id: string, overrides: Partial<Container> = {}): Container {
  return {
    id,
    identityKey: id,
    name: id,
    image: 'nginx',
    icon: '',
    currentTag: 'latest',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'custom',
    updateKind: null,
    bouncer: 'safe',
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

const translate = (key: string) => `t:${key}`;
const dimKey = (name: string) => `t:containerComponents.fleetDimensions.${name}`;

function setup(rows: Container[]) {
  const containers = ref(rows);
  return { containers, fleet: useFleetDimensions(containers) };
}

describe('useFleetDimensions mutants', () => {
  beforeEach(() => {
    Object.assign(preferences.containers.fleet, DEFAULTS.containers.fleet);
  });

  describe('option lists', () => {
    it('sorts agent options by label with local watchers first and de-duplicates them', () => {
      const { fleet } = setup([
        container('z', { agent: 'zeta' }),
        container('a', { agent: 'alpha' }),
        container('l1'),
        container('l2'),
        container('a2', { agent: 'alpha' }),
      ]);
      expect(fleet.agentOptions.value).toEqual([
        { value: JSON.stringify(['local']), label: '', labelKey: 'local' },
        { value: JSON.stringify(['agent', 'alpha']), label: 'alpha' },
        { value: JSON.stringify(['agent', 'zeta']), label: 'zeta' },
      ]);
    });

    it('builds registry options with exact values, labels and the unknown label key', () => {
      const { fleet } = setup([
        container('both', { registryName: 'quay', registryUrl: 'https://quay.io' }),
        container('name', { registryName: 'hub' }),
        container('url', { registryUrl: 'https://url.example' }),
        container('none'),
      ]);
      expect(fleet.registryOptions.value).toEqual([
        { value: JSON.stringify(['', '']), label: '', labelKey: 'unknown' },
        { value: JSON.stringify(['', 'https://url.example']), label: 'https://url.example' },
        { value: JSON.stringify(['hub', '']), label: 'hub' },
        {
          value: JSON.stringify(['quay', 'https://quay.io']),
          label: 'quay · https://quay.io',
        },
      ]);
    });

    it('sorts options even when the input order differs from label order', () => {
      const { fleet } = setup([
        container('c', { registryName: 'charlie' }),
        container('a', { registryName: 'alpha' }),
        container('b', { registryName: 'bravo' }),
      ]);
      expect(fleet.registryOptions.value.map((option) => option.label)).toEqual([
        'alpha',
        'bravo',
        'charlie',
      ]);
    });
  });

  describe('grouping', () => {
    it('keys and names every dimension exactly', () => {
      const { fleet } = setup([]);
      const rows = [
        container('web', {
          agent: 'edge',
          registryName: 'quay',
          registryUrl: 'https://quay.io',
          status: 'stopped',
        }),
      ];
      const expectKey = (by: string, label: string, value: string) =>
        JSON.stringify(['fleet', by, label, value]);

      fleet.groupBy.value = 'agent';
      expect(fleet.group(rows, translate)).toMatchObject([
        {
          key: expectKey('agent', '', JSON.stringify(['agent', 'edge'])),
          name: 'edge',
          containerCount: 1,
        },
      ]);

      fleet.groupBy.value = 'registry';
      expect(fleet.group(rows, translate)).toMatchObject([
        {
          key: expectKey('registry', '', JSON.stringify(['quay', 'https://quay.io'])),
          name: 'quay · https://quay.io',
        },
      ]);

      fleet.groupBy.value = 'status';
      expect(fleet.group(rows, translate)).toMatchObject([
        { key: expectKey('status', '', 'stopped'), name: dimKey('stopped') },
      ]);

      fleet.groupBy.value = 'tagType';
      expect(fleet.group(rows, translate)).toMatchObject([
        { key: expectKey('tagType', '', 'tag'), name: dimKey('tag') },
      ]);
    });

    it('names local, unknown-registry and missing/empty label buckets through their label keys', () => {
      const { fleet } = setup([]);
      fleet.groupBy.value = 'agent';
      expect(fleet.group([container('l')], translate)).toMatchObject([
        {
          key: JSON.stringify(['fleet', 'agent', '', JSON.stringify(['local'])]),
          name: dimKey('local'),
        },
      ]);

      fleet.groupBy.value = 'registry';
      expect(fleet.group([container('r')], translate)).toMatchObject([
        {
          key: JSON.stringify(['fleet', 'registry', '', JSON.stringify(['', ''])]),
          name: dimKey('unknown'),
        },
      ]);
      // A registry with only one of name/url is a real registry, not the unknown bucket.
      expect(fleet.group([container('n', { registryName: 'hub' })], translate)[0].name).toBe('hub');
      expect(
        fleet.group([container('u', { registryUrl: 'https://u.example' })], translate)[0].name,
      ).toBe('https://u.example');

      fleet.groupBy.value = 'label';
      fleet.groupLabel.value = 'team';
      const groups = fleet.group(
        [
          container('missing', { labels: {} }),
          container('nolabels'),
          container('empty', { labels: { team: '' } }),
          container('ops', { labels: { team: 'ops' } }),
        ],
        translate,
      );
      expect(groups.map((group) => [group.name, group.containerCount, group.key])).toEqual([
        ['ops', 1, JSON.stringify(['fleet', 'label', 'team', JSON.stringify(['value', 'ops'])])],
        [
          dimKey('emptyValue'),
          1,
          JSON.stringify(['fleet', 'label', 'team', JSON.stringify(['value', ''])]),
        ],
        [
          dimKey('missingLabel'),
          2,
          JSON.stringify(['fleet', 'label', 'team', JSON.stringify(['missing'])]),
        ],
      ]);
    });

    it('does not tag a non-empty label value with the empty-value key', () => {
      const { fleet } = setup([]);
      fleet.groupBy.value = 'label';
      fleet.groupLabel.value = 'team';
      expect(
        fleet.group([container('a', { labels: { team: 'x' } })], translate).map((g) => g.name),
      ).toEqual(['x']);
    });
  });

  describe('matching', () => {
    it('matches the registry filter on the exact name and url pair', () => {
      const { fleet } = setup([]);
      fleet.registry.value = JSON.stringify(['', 'https://u.example']);
      expect(fleet.matches(container('u', { registryUrl: 'https://u.example' }))).toBe(true);
      expect(fleet.matches(container('n', { registryName: 'https://u.example' }))).toBe(false);
      fleet.registry.value = JSON.stringify(['hub', '']);
      expect(fleet.matches(container('n', { registryName: 'hub' }))).toBe(true);
      expect(fleet.matches(container('none'))).toBe(false);
    });
  });
});
