import { nextTick, ref } from 'vue';
import type { Container } from '@/types/container';
import { setTestPreferences } from '../helpers/preferences';

function makeContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'c1',
    identityKey: 'c1',
    name: 'nginx',
    image: 'nginx:latest',
    icon: '',
    currentTag: 'latest',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

describe('useContainerFilters', () => {
  const containers = ref<Container[]>([
    makeContainer({
      id: 'c1',
      name: 'nginx',
      image: 'nginx:latest',
      status: 'running',
      registry: 'dockerhub',
      bouncer: 'safe',
      server: 'local',
      updateKind: 'minor',
      newTag: '1.26',
    }),
    makeContainer({
      id: 'c2',
      name: 'postgres',
      image: 'postgres:16',
      status: 'stopped',
      registry: 'ghcr',
      bouncer: 'unsafe',
      server: 'remote',
      updateKind: 'major',
      newTag: '17.0',
    }),
    makeContainer({
      id: 'c3',
      name: 'redis',
      image: 'redis:7',
      status: 'running',
      registry: 'custom',
      bouncer: 'blocked',
      server: 'local',
      updateKind: null,
      newTag: null,
    }),
  ]);

  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  async function loadFilters() {
    const mod = await import('@/composables/useContainerFilters');
    return mod.useContainerFilters(containers);
  }

  describe('initial state', () => {
    it('should return all containers with no filters', async () => {
      const filters = await loadFilters();
      expect(filters.filteredContainers.value).toHaveLength(3);
    });

    it('should have zero active filters', async () => {
      const filters = await loadFilters();
      expect(filters.activeFilterCount.value).toBe(0);
    });

    it('should default showFilters to false', async () => {
      const filters = await loadFilters();
      expect(filters.showFilters.value).toBe(false);
    });
  });

  describe('search', () => {
    it('should filter by container name (case-insensitive)', async () => {
      const filters = await loadFilters();
      filters.filterSearch.value = 'NGINX';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('nginx');
    });

    it('should filter by image name', async () => {
      const filters = await loadFilters();
      filters.filterSearch.value = 'postgres:16';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].id).toBe('c2');
    });

    it('should return empty when no match', async () => {
      const filters = await loadFilters();
      filters.filterSearch.value = 'nonexistent';
      expect(filters.filteredContainers.value).toHaveLength(0);
    });
  });

  describe('filter by status', () => {
    it('should filter running containers', async () => {
      const filters = await loadFilters();
      filters.filterStatus.value = 'running';
      expect(filters.filteredContainers.value).toHaveLength(2);
    });

    it('should filter stopped containers', async () => {
      const filters = await loadFilters();
      filters.filterStatus.value = 'stopped';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('postgres');
    });
  });

  describe('filter by registry', () => {
    it('should filter by dockerhub', async () => {
      const filters = await loadFilters();
      filters.filterRegistry.value = 'dockerhub';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('nginx');
    });

    it('should filter by ghcr', async () => {
      const filters = await loadFilters();
      filters.filterRegistry.value = 'ghcr';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('postgres');
    });
  });

  describe('filter by bouncer', () => {
    it('should filter by safe', async () => {
      const filters = await loadFilters();
      filters.filterBouncer.value = 'safe';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('nginx');
    });

    it('should filter by blocked', async () => {
      const filters = await loadFilters();
      filters.filterBouncer.value = 'blocked';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('redis');
    });
  });

  describe('filter by server', () => {
    it('should filter by local', async () => {
      const filters = await loadFilters();
      filters.filterServer.value = 'local';
      expect(filters.filteredContainers.value).toHaveLength(2);
    });

    it('should filter by remote', async () => {
      const filters = await loadFilters();
      filters.filterServer.value = 'remote';
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('postgres');
    });
  });

  describe('filter by kind', () => {
    it('should filter by specific updateKind', async () => {
      const filters = await loadFilters();
      filters.filterKinds.value = ['minor'];
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('nginx');
    });

    it('should match any of several selected kinds', async () => {
      const filters = await loadFilters();
      filters.filterKinds.value = ['minor', 'major'];
      expect(filters.filteredContainers.value.map((c) => c.name).sort()).toEqual([
        'nginx',
        'postgres',
      ]);
      expect(filters.activeFilterCount.value).toBe(1);
    });

    it('should treat an empty selection as all containers', async () => {
      const filters = await loadFilters();
      filters.filterKinds.value = [];
      expect(filters.filteredContainers.value).toHaveLength(3);
      expect(filters.activeFilterCount.value).toBe(0);
    });

    it('should filter by major', async () => {
      const filters = await loadFilters();
      filters.filterKinds.value = ['major'];
      expect(filters.filteredContainers.value).toHaveLength(1);
      expect(filters.filteredContainers.value[0].name).toBe('postgres');
    });

    it('should filter version updates to major, minor, and patch kinds', async () => {
      const versionKinds = ref<Container[]>([
        makeContainer({ id: 'c1', name: 'major-update', updateKind: 'major' }),
        makeContainer({ id: 'c2', name: 'minor-update', updateKind: 'minor' }),
        makeContainer({ id: 'c3', name: 'patch-update', updateKind: 'patch' }),
        makeContainer({ id: 'c4', name: 'digest-update', updateKind: 'digest' }),
        makeContainer({ id: 'c5', name: 'no-update', updateKind: null }),
      ]);
      const mod = await import('@/composables/useContainerFilters');
      const filters = mod.useContainerFilters(versionKinds);
      filters.filterKinds.value = ['version'];

      expect(filters.filteredContainers.value.map((c) => c.name)).toEqual([
        'major-update',
        'minor-update',
        'patch-update',
      ]);
    });

    it('should filter "any" to containers with a newTag', async () => {
      const filters = await loadFilters();
      filters.filterKinds.value = ['any'];
      expect(filters.filteredContainers.value).toHaveLength(2);
      expect(filters.filteredContainers.value.map((c) => c.name).sort()).toEqual([
        'nginx',
        'postgres',
      ]);
    });

    it('#498: does not treat informational pinned insight as an actionable update', async () => {
      const insightOnly = makeContainer({
        id: 'c5',
        name: 'insight-only',
        newTag: null,
        updateKind: null,
        updateInsight: { tag: 'v2.0.0', kind: 'minor' },
      });
      const mod = await import('@/composables/useContainerFilters');
      const localContainers = ref([...containers.value, insightOnly]);
      const filters = mod.useContainerFilters(localContainers);
      filters.filterKinds.value = ['any'];

      expect(filters.filteredContainers.value.map((c) => c.name).sort()).toEqual([
        'nginx',
        'postgres',
      ]);
    });

    it('should filter blocked containers only when they have a newTag', async () => {
      const blockedWithTag = makeContainer({
        id: 'c4',
        name: 'api',
        image: 'api:latest',
        bouncer: 'blocked',
        newTag: '2.0',
      });
      const mod = await import('@/composables/useContainerFilters');
      const localContainers = ref([...containers.value, blockedWithTag]);
      const filters = mod.useContainerFilters(localContainers);
      filters.filterKinds.value = ['blocked'];

      expect(filters.filteredContainers.value.map((c) => c.name)).toEqual(['api']);
    });
  });

  describe('activeFilterCount', () => {
    it('should count each non-default filter', async () => {
      const filters = await loadFilters();
      filters.filterStatus.value = 'running';
      expect(filters.activeFilterCount.value).toBe(1);
      filters.filterRegistry.value = 'ghcr';
      expect(filters.activeFilterCount.value).toBe(2);
      filters.filterBouncer.value = 'safe';
      filters.filterServer.value = 'local';
      filters.filterKinds.value = ['major'];
      expect(filters.activeFilterCount.value).toBe(5);
    });

    it('should not count search in activeFilterCount', async () => {
      const filters = await loadFilters();
      filters.filterSearch.value = 'nginx';
      expect(filters.activeFilterCount.value).toBe(0);
    });
  });

  describe('clearFilters', () => {
    it('should reset all filters to defaults', async () => {
      const filters = await loadFilters();
      filters.filterSearch.value = 'test';
      filters.filterStatus.value = 'running';
      filters.filterRegistry.value = 'ghcr';
      filters.filterBouncer.value = 'safe';
      filters.filterServer.value = 'remote';
      filters.filterKinds.value = ['major'];

      filters.clearFilters();

      expect(filters.filterSearch.value).toBe('');
      expect(filters.filterStatus.value).toBe('all');
      expect(filters.filterRegistry.value).toBe('all');
      expect(filters.filterBouncer.value).toBe('all');
      expect(filters.filterServer.value).toBe('all');
      expect(filters.filterKinds.value).toEqual([]);
      expect(filters.filteredContainers.value).toHaveLength(3);
    });
  });

  describe('combined filters', () => {
    it('should apply search and status together', async () => {
      const filters = await loadFilters();
      filters.filterSearch.value = 'nginx';
      filters.filterStatus.value = 'stopped';
      expect(filters.filteredContainers.value).toHaveLength(0);
    });

    it('should apply multiple dropdown filters', async () => {
      const filters = await loadFilters();
      filters.filterStatus.value = 'running';
      filters.filterServer.value = 'local';
      expect(filters.filteredContainers.value).toHaveLength(2);
    });
  });

  describe('preferences persistence', () => {
    it('should persist filter selections to preferences', async () => {
      const filters = await loadFilters();
      const { flushPreferences } = await import('@/preferences/store');
      filters.filterStatus.value = 'running';
      filters.filterRegistry.value = 'ghcr';
      await nextTick();
      flushPreferences();
      const raw = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(raw.containers.filters.status).toBe('running');
      expect(raw.containers.filters.registry).toBe('ghcr');
      expect(raw.containers.filters.bouncer).toBe('all');
    });

    it('should restore filter selections from preferences', async () => {
      setTestPreferences({
        containers: {
          filters: {
            status: 'stopped',
            registry: 'ghcr',
            bouncer: 'all',
            server: 'remote',
            kind: ['major', 'minor'],
          },
        },
      });
      const filters = await loadFilters();
      expect(filters.filterStatus.value).toBe('stopped');
      expect(filters.filterRegistry.value).toBe('ghcr');
      expect(filters.filterServer.value).toBe('remote');
      expect(filters.filterKinds.value).toEqual(['major', 'minor']);
    });

    it('should read a legacy single-string kind from saved preferences', async () => {
      localStorage.setItem(
        'dd-preferences',
        JSON.stringify({ schemaVersion: 13, containers: { filters: { kind: 'patch' } } }),
      );
      const filters = await loadFilters();
      expect(filters.filterKinds.value).toEqual(['patch']);
    });

    it('should read a legacy "all" kind as no selection', async () => {
      localStorage.setItem(
        'dd-preferences',
        JSON.stringify({ schemaVersion: 13, containers: { filters: { kind: 'all' } } }),
      );
      const filters = await loadFilters();
      expect(filters.filterKinds.value).toEqual([]);
    });

    it('should normalise a legacy string that reaches the composable unmigrated', async () => {
      const { preferences } = await import('@/preferences/store');
      (preferences.containers.filters as { kind: unknown }).kind = 'minor';
      const filters = await loadFilters();
      expect(filters.filterKinds.value).toEqual(['minor']);
    });

    it('should persist the kind selection as an array', async () => {
      const filters = await loadFilters();
      const { flushPreferences } = await import('@/preferences/store');
      filters.filterKinds.value = ['patch', 'minor'];
      await nextTick();
      flushPreferences();
      const raw = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(raw.containers.filters.kind).toEqual(['patch', 'minor']);
    });

    it('should not persist search text', async () => {
      const filters = await loadFilters();
      const { flushPreferences } = await import('@/preferences/store');
      filters.filterSearch.value = 'nginx';
      await nextTick();
      flushPreferences();
      const raw = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(raw.containers.filters.search).toBeUndefined();
    });

    it('should handle corrupt localStorage gracefully', async () => {
      localStorage.setItem('dd-preferences', 'bad-json');
      const filters = await loadFilters();
      expect(filters.filterStatus.value).toBe('all');
      expect(filters.filterRegistry.value).toBe('all');
    });

    it('should clear persisted filters when clearFilters is called', async () => {
      const filters = await loadFilters();
      const { flushPreferences } = await import('@/preferences/store');
      filters.filterStatus.value = 'running';
      filters.filterRegistry.value = 'ghcr';
      await nextTick();
      filters.clearFilters();
      await nextTick();
      flushPreferences();
      const raw = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(raw.containers.filters.status).toBe('all');
      expect(raw.containers.filters.registry).toBe('all');
    });
  });

  describe('hidePinned filter', () => {
    it('hides pinned containers even when they use floating version aliases', async () => {
      const mixed = ref<Container[]>([
        makeContainer({ id: 'c1', name: 'floating', currentTag: 'latest', tagPinned: false }),
        makeContainer({
          id: 'c2',
          name: 'pinned',
          currentTag: '16-alpine',
          tagPrecision: 'floating',
          tagPinned: true,
        }),
        makeContainer({ id: 'c3', name: 'unset' }),
      ]);
      const mod = await import('@/composables/useContainerFilters');
      const filters = mod.useContainerFilters(mixed);

      filters.filterHidePinned.value = true;
      await nextTick();

      expect(filters.filteredContainers.value.map((c) => c.name)).toEqual(['floating', 'unset']);
    });

    it('persists hidePinned to preferences', async () => {
      const filters = await loadFilters();
      const { flushPreferences, preferences } = await import('@/preferences/store');

      expect(preferences.containers.filters.hidePinned).toBe(false);

      filters.filterHidePinned.value = true;
      await nextTick();

      expect(preferences.containers.filters.hidePinned).toBe(true);

      flushPreferences();
      const raw = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(raw.containers.filters.hidePinned).toBe(true);
    });

    it('counts hidePinned in active filter count', async () => {
      const filters = await loadFilters();
      expect(filters.activeFilterCount.value).toBe(0);

      filters.filterHidePinned.value = true;
      await nextTick();

      expect(filters.activeFilterCount.value).toBe(1);
    });

    it('resets hidePinned on clearFilters', async () => {
      const filters = await loadFilters();
      filters.filterHidePinned.value = true;
      await nextTick();

      filters.clearFilters();
      await nextTick();

      expect(filters.filterHidePinned.value).toBe(false);
    });
  });

  describe('stack and network filters', () => {
    const fleet = () =>
      ref<Container[]>([
        makeContainer({
          id: 'web',
          identityKey: 'web',
          name: 'web',
          labels: { 'com.docker.compose.project': 'shop' },
          details: { ports: [], volumes: [], env: [], labels: [], networks: ['proxy', 'shop'] },
        }),
        makeContainer({
          id: 'graf',
          identityKey: 'graf',
          name: 'graf',
          dockerName: 'graf',
          labels: { 'com.docker.compose.project': 'metrics' },
          details: { ports: [], volumes: [], env: [], labels: [], networks: ['proxy'] },
        }),
        makeContainer({ id: 'old', identityKey: 'old', name: 'old' }),
      ]);
    const names = (list: Container[]) => list.map((container) => container.name);

    async function load() {
      const mod = await import('@/composables/useContainerFilters');
      return mod.useContainerFilters(fleet());
    }

    it('narrows by stack and by network, and clears both', async () => {
      const filters = await load();
      filters.filterNetwork.value = 'proxy';
      expect(names(filters.filteredContainers.value)).toEqual(['web', 'graf']);
      filters.filterStack.value = 'shop';
      expect(names(filters.filteredContainers.value)).toEqual(['web']);
      expect(filters.activeFilterCount.value).toBe(2);
      filters.clearFilters();
      expect(filters.filterStack.value).toBe('');
      expect(filters.filterNetwork.value).toBe('');
      expect(filters.filteredContainers.value).toHaveLength(3);
    });

    it('matches a container that borrows the network of another', async () => {
      const list = fleet();
      list.value.push(
        makeContainer({
          id: 'dependent',
          identityKey: 'dependent',
          name: 'dependent',
          details: {
            ports: [],
            volumes: [],
            env: [],
            labels: [],
            networks: [],
            networkParent: 'graf',
          },
        }),
      );
      const mod = await import('@/composables/useContainerFilters');
      const filters = mod.useContainerFilters(list);
      filters.filterNetwork.value = 'proxy';
      expect(names(filters.filteredContainers.value)).toEqual(['web', 'graf', 'dependent']);
    });

    it('follows manual groups for the stack', async () => {
      const { preferences } = await import('@/preferences/store');
      preferences.containers.manualGroups = { old: 'shop' };
      const filters = await load();
      filters.filterStack.value = 'shop';
      expect(names(filters.filteredContainers.value)).toEqual(['web', 'old']);
    });

    it('filters one host and watcher even when other scopes use the same network name', async () => {
      const list = fleet();
      list.value.push(
        makeContainer({
          id: 'remote',
          name: 'remote',
          agent: 'nas',
          watcher: 'docker',
          details: { ports: [], volumes: [], env: [], labels: [], networks: ['proxy'] },
        }),
        makeContainer({
          id: 'other-watcher',
          name: 'other-watcher',
          agent: 'nas',
          watcher: 'docker2',
          details: { ports: [], volumes: [], env: [], labels: [], networks: ['proxy'] },
        }),
      );
      const { useContainerFilters } = await import('@/composables/useContainerFilters');
      const filters = useContainerFilters(list);
      filters.setNetworkFilter('proxy', '["nas","docker"]');
      expect(names(filters.filteredContainers.value)).toEqual(['remote']);

      filters.setNetworkFilter('proxy');
      expect(names(filters.filteredContainers.value)).toEqual([
        'web',
        'graf',
        'remote',
        'other-watcher',
      ]);
      filters.setNetworkFilter('proxy', '["nas","docker2"]');
      filters.clearFilters();
      expect(filters.filterNetworkScope.value).toBe('');
      expect(filters.filteredContainers.value).toHaveLength(5);
    });

    it('persists and restores both', async () => {
      const filters = await load();
      const { flushPreferences } = await import('@/preferences/store');
      filters.filterStack.value = 'shop';
      filters.setNetworkFilter('proxy', '["nas","docker"]');
      await nextTick();
      flushPreferences();
      const raw = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(raw.containers.filters).toMatchObject({
        stack: 'shop',
        network: 'proxy',
        networkScope: '["nas","docker"]',
      });

      vi.resetModules();
      const restored = await load();
      expect(restored.filterStack.value).toBe('shop');
      expect(restored.filterNetwork.value).toBe('proxy');
      expect(restored.filterNetworkScope.value).toBe('["nas","docker"]');
    });
  });
});
