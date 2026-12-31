import { readonly } from 'vue';
import { FLEET_TAG_TYPES, type FleetPreferences } from '../preferences/schema';
import { getBasePath } from '../utils/base-path';
import { formatLabelFilter, parseLabelFilter } from '../utils/label-filter';
import type { useContainerFilters } from './useContainerFilters';
import { useStorageRef } from './useStorageRef';

export const MAX_SEARCH_NAME_LENGTH = 80;

export interface ContainerSearchFilters {
  search: string;
  status: string;
  registry: string;
  bouncer: string;
  server: string;
  stack: string;
  network: string;
  networkScope: string;
  kinds: string[];
  hidePinned: boolean;
  agent: string;
  registryEndpoint: string;
  tagType: FleetPreferences['tagType'];
  label: string;
}

interface ContainerSavedSearch {
  name: string;
  filters: ContainerSearchFilters;
}

type ContainerFilters = ReturnType<typeof useContainerFilters>;

export function readContainerSearch(state: ContainerFilters): ContainerSearchFilters {
  const { fleet } = state;
  return {
    search: state.filterSearch.value,
    status: state.filterStatus.value,
    registry: state.filterRegistry.value,
    bouncer: state.filterBouncer.value,
    server: state.filterServer.value,
    stack: state.filterStack.value,
    network: state.filterNetwork.value,
    networkScope: state.filterNetworkScope.value,
    kinds: [...state.filterKinds.value],
    hidePinned: state.filterHidePinned.value,
    agent: fleet.agent.value,
    registryEndpoint: fleet.registry.value,
    tagType: fleet.tagType.value,
    label: formatLabelFilter(fleet.labelKey.value, fleet.labelMatch.value, fleet.labelValue.value),
  };
}

export function applyContainerSearch(state: ContainerFilters, filters: ContainerSearchFilters) {
  state.filterSearch.value = filters.search;
  state.filterStatus.value = filters.status;
  state.filterRegistry.value = filters.registry;
  state.filterBouncer.value = filters.bouncer;
  state.filterServer.value = filters.server;
  state.filterStack.value = filters.stack;
  state.setNetworkFilter(filters.network, filters.networkScope);
  state.filterKinds.value = [...filters.kinds];
  state.filterHidePinned.value = filters.hidePinned;
  const { fleet } = state;
  fleet.agent.value = filters.agent;
  fleet.registry.value = filters.registryEndpoint;
  fleet.tagType.value = filters.tagType;
  const label = parseLabelFilter(filters.label);
  fleet.labelKey.value = label.key;
  fleet.labelValue.value = label.value;
  fleet.labelMatch.value = label.match;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasSearchFields(value: unknown): value is ContainerSearchFilters {
  if (!isRecord(value) || typeof value.hidePinned !== 'boolean') return false;
  if (
    !Array.isArray(value.kinds) ||
    !(FLEET_TAG_TYPES as readonly unknown[]).includes(value.tagType)
  ) {
    return false;
  }
  const strings = [
    value.search,
    value.status,
    value.registry,
    value.bouncer,
    value.server,
    value.stack,
    value.network,
    value.networkScope,
    value.agent,
    value.registryEndpoint,
    value.label,
    ...value.kinds,
  ];
  return strings.every((field) => typeof field === 'string');
}

function normalizeName(value: string): string {
  return value.trim().normalize().toLowerCase();
}

function isSearchName(value: unknown): value is string {
  return (
    typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_SEARCH_NAME_LENGTH
  );
}

function isSavedSearch(entry: unknown): entry is ContainerSavedSearch {
  return isRecord(entry) && isSearchName(entry.name) && hasSearchFields(entry.filters);
}

function isSavedSearchList(value: unknown): value is ContainerSavedSearch[] {
  if (!Array.isArray(value) || !value.every(isSavedSearch)) {
    return false;
  }
  return new Set(value.map(({ name }) => normalizeName(name))).size === value.length;
}

export function useContainerSavedSearches() {
  const key = `dd-containers-saved-searches-v1${getBasePath()}`;
  const savedSearches = useStorageRef<ContainerSavedSearch[]>(key, [], isSavedSearchList);

  function saveSearch(name: string, filters: ContainerSearchFilters) {
    const trimmedName = name.trim();
    if (!isSearchName(trimmedName)) return 'invalid';
    if (savedSearches.value.some((search) => normalizeName(search.name) === normalizeName(name))) {
      return 'duplicate';
    }
    savedSearches.value = [...savedSearches.value, { name: trimmedName, filters }];
    return 'saved';
  }

  function deleteSearch(name: string) {
    savedSearches.value = savedSearches.value.filter((search) => search.name !== name);
  }

  return { savedSearches: readonly(savedSearches), saveSearch, deleteSearch };
}
