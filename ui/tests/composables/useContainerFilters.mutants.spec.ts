import { ref } from 'vue';
import type { Container } from '@/types/container';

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

describe('useContainerFilters mutants', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  async function load(rows: Container[]) {
    const mod = await import('@/composables/useContainerFilters');
    return mod.useContainerFilters(ref(rows));
  }

  it('matches the search text against the name regardless of case', async () => {
    const filters = await load([
      makeContainer({ id: 'a', name: 'MyApp', image: 'registry/other:1' }),
      makeContainer({ id: 'b', name: 'db', image: 'postgres:16' }),
    ]);

    filters.filterSearch.value = 'myapp';
    expect(filters.filteredContainers.value.map((c) => c.id)).toEqual(['a']);

    filters.filterSearch.value = 'MYAPP';
    expect(filters.filteredContainers.value.map((c) => c.id)).toEqual(['a']);
  });

  it('matches the search text against the image regardless of case', async () => {
    const filters = await load([
      makeContainer({ id: 'a', name: 'web', image: 'Registry/Postgres:16' }),
      makeContainer({ id: 'b', name: 'db', image: 'redis:7' }),
    ]);

    filters.filterSearch.value = 'postgres';

    expect(filters.filteredContainers.value.map((c) => c.id)).toEqual(['a']);
  });

  it('adds the pinned toggle and the fleet dimension filters together', async () => {
    const filters = await load([makeContainer()]);

    filters.filterHidePinned.value = true;
    filters.fleet.labelKey.value = 'app';
    filters.filterStatus.value = 'exited';

    expect(filters.fleet.activeFilterCount.value).toBe(1);
    expect(filters.activeFilterCount.value).toBe(3);
  });
});
