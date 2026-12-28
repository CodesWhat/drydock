import { computed, type Ref, ref, watch } from 'vue';
import { preferences } from '../preferences/store';
import { normalizeKindFilter } from '../preferences/validators';
import type { Container } from '../types/container';
import {
  createNetworkResolver,
  getContainerNetworkScope,
  getContainerStack,
} from '../utils/container-membership';
import { matchesHidePinnedFilter } from '../utils/hide-pinned';
import { useFleetDimensions } from './useFleetDimensions';

const DEFAULT_FILTER_VALUE = 'all';

interface ContainerFilterCriteria {
  search: string;
  status: string;
  registry: string;
  bouncer: string;
  server: string;
  /** '' means all. */
  stack: string;
  network: string;
  networkScope: string;
  /** A container's networks, including ones borrowed from another container. */
  networksOf: (container: Container) => string[] | undefined;
  /** Selected update kinds; empty means all containers. */
  kinds: string[];
  hidePinned: boolean;
}

type ContainerFilterMatcher = (container: Container, criteria: ContainerFilterCriteria) => boolean;

interface PersistedFilterRefs {
  status: Ref<string>;
  registry: Ref<string>;
  bouncer: Ref<string>;
  server: Ref<string>;
  stack: Ref<string>;
  network: Ref<string>;
  networkScope: Ref<string>;
  kinds: Ref<string[]>;
}

interface PersistedFilterValues {
  status: string;
  registry: string;
  bouncer: string;
  server: string;
  stack: string;
  network: string;
  networkScope: string;
  kinds: string[];
}

function getPersistedFilterValues(filters: PersistedFilterRefs): PersistedFilterValues {
  return {
    status: filters.status.value,
    registry: filters.registry.value,
    bouncer: filters.bouncer.value,
    server: filters.server.value,
    stack: filters.stack.value,
    network: filters.network.value,
    networkScope: filters.networkScope.value,
    kinds: [...filters.kinds.value],
  };
}

function persistFilterValues(values: PersistedFilterValues): void {
  preferences.containers.filters.status = values.status;
  preferences.containers.filters.registry = values.registry;
  preferences.containers.filters.bouncer = values.bouncer;
  preferences.containers.filters.server = values.server;
  preferences.containers.filters.stack = values.stack;
  preferences.containers.filters.network = values.network;
  preferences.containers.filters.networkScope = values.networkScope;
  preferences.containers.filters.kind = values.kinds;
}

function clearPersistedFilterRefs(filters: PersistedFilterRefs): void {
  filters.status.value = DEFAULT_FILTER_VALUE;
  filters.registry.value = DEFAULT_FILTER_VALUE;
  filters.bouncer.value = DEFAULT_FILTER_VALUE;
  filters.server.value = DEFAULT_FILTER_VALUE;
  filters.stack.value = '';
  filters.network.value = '';
  filters.networkScope.value = '';
  filters.kinds.value = [];
}

function matchesSearchFilter(container: Container, search: string): boolean {
  if (!search) {
    return true;
  }
  const query = search.toLowerCase();
  return (
    container.name.toLowerCase().includes(query) || container.image.toLowerCase().includes(query)
  );
}

function matchesExactFilter(selected: string, candidate: string): boolean {
  return selected === DEFAULT_FILTER_VALUE || selected === candidate;
}

function matchesStackFilter(container: Container, stack: string): boolean {
  return !stack || getContainerStack(container, preferences.containers.manualGroups) === stack;
}

function matchesNetworkFilter(container: Container, criteria: ContainerFilterCriteria): boolean {
  if (!criteria.network) return true;
  if (criteria.networkScope && getContainerNetworkScope(container) !== criteria.networkScope) {
    return false;
  }
  return !!criteria.networksOf(container)?.includes(criteria.network);
}

function matchesSingleKind(container: Container, selectedKind: string): boolean {
  if (selectedKind === 'any') {
    return Boolean(container.newTag);
  }
  if (selectedKind === 'version') {
    // Real version upgrades only — major/minor/patch. Excludes digest-only
    // churn, which floods the view on fleets that rebuild images daily (#538).
    return (
      container.updateKind === 'major' ||
      container.updateKind === 'minor' ||
      container.updateKind === 'patch'
    );
  }
  if (selectedKind === 'blocked') {
    return Boolean(container.newTag) && container.bouncer === 'blocked';
  }
  return container.updateKind === selectedKind;
}

function matchesKindFilter(container: Container, selectedKinds: string[]): boolean {
  return selectedKinds.length === 0 || selectedKinds.some((k) => matchesSingleKind(container, k));
}

const CONTAINER_FILTER_MATCHERS: readonly ContainerFilterMatcher[] = [
  (container, criteria) => matchesSearchFilter(container, criteria.search),
  (container, criteria) => matchesExactFilter(criteria.status, container.status),
  (container, criteria) => matchesExactFilter(criteria.registry, container.registry),
  (container, criteria) => matchesExactFilter(criteria.bouncer, container.bouncer),
  (container, criteria) => matchesExactFilter(criteria.server, container.server),
  (container, criteria) => matchesStackFilter(container, criteria.stack),
  matchesNetworkFilter,
  (container, criteria) => matchesKindFilter(container, criteria.kinds),
  (container, criteria) => matchesHidePinnedFilter(container, criteria.hidePinned),
];

function matchesContainerFilters(container: Container, criteria: ContainerFilterCriteria): boolean {
  return CONTAINER_FILTER_MATCHERS.every((matcher) => matcher(container, criteria));
}

export function useContainerFilters(containers: Ref<Container[]>) {
  const fleet = useFleetDimensions(containers);
  const filterSearch = ref('');
  const filterStatus = ref(preferences.containers.filters.status);
  const filterRegistry = ref(preferences.containers.filters.registry);
  const filterBouncer = ref(preferences.containers.filters.bouncer);
  const filterServer = ref(preferences.containers.filters.server);
  const filterStack = ref(preferences.containers.filters.stack);
  const filterNetwork = ref(preferences.containers.filters.network);
  const filterNetworkScope = ref(preferences.containers.filters.networkScope);
  // Normalised on read so a legacy string value (older saved preferences) still works.
  const filterKinds = ref<string[]>(normalizeKindFilter(preferences.containers.filters.kind));
  const filterHidePinned = ref(preferences.containers.filters.hidePinned);
  const showFilters = ref(false);
  const persistedFilterRefs: PersistedFilterRefs = {
    status: filterStatus,
    registry: filterRegistry,
    bouncer: filterBouncer,
    server: filterServer,
    stack: filterStack,
    network: filterNetwork,
    networkScope: filterNetworkScope,
    kinds: filterKinds,
  };

  watch(Object.values(persistedFilterRefs), () => {
    persistFilterValues(getPersistedFilterValues(persistedFilterRefs));
  });

  watch(filterHidePinned, (value) => {
    preferences.containers.filters.hidePinned = value;
  });

  const activeFilterCount = computed(() => {
    const dropdownCount = [filterStatus, filterBouncer, filterRegistry, filterServer].filter(
      (f) => f.value !== DEFAULT_FILTER_VALUE,
    ).length;
    return (
      dropdownCount +
      (filterStack.value ? 1 : 0) +
      (filterNetwork.value ? 1 : 0) +
      (filterKinds.value.length > 0 ? 1 : 0) +
      (filterHidePinned.value ? 1 : 0) +
      fleet.activeFilterCount.value
    );
  });

  const filteredContainers = computed(() => {
    const resolve = createNetworkResolver(containers.value);
    const criteria: ContainerFilterCriteria = {
      search: filterSearch.value,
      status: filterStatus.value,
      registry: filterRegistry.value,
      bouncer: filterBouncer.value,
      server: filterServer.value,
      stack: filterStack.value,
      network: filterNetwork.value,
      networkScope: filterNetworkScope.value,
      networksOf: (container) => resolve(container).networks,
      kinds: filterKinds.value,
      hidePinned: filterHidePinned.value,
    };
    return containers.value.filter(
      (container) => matchesContainerFilters(container, criteria) && fleet.matches(container),
    );
  });

  function setNetworkFilter(name: string, scope = '') {
    filterNetwork.value = name;
    filterNetworkScope.value = name ? scope : '';
  }

  function clearFilters() {
    fleet.clearFilters();
    filterSearch.value = '';
    filterHidePinned.value = false;
    clearPersistedFilterRefs(persistedFilterRefs);
  }

  return {
    fleet,
    filterSearch,
    filterStatus,
    filterRegistry,
    filterBouncer,
    filterServer,
    filterStack,
    filterNetwork,
    filterNetworkScope,
    setNetworkFilter,
    filterKinds,
    filterHidePinned,
    showFilters,
    activeFilterCount,
    filteredContainers,
    clearFilters,
  };
}
