<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ContainerSearchFilters } from '../../composables/useContainerSavedSearches';
import type { PickerColumn } from '../../composables/useViewColumnVisibility';
import { FLEET_TAG_TYPES } from '../../preferences/schema';
import { preferences } from '../../preferences/store';
import { getContainerNetworks, getContainerStack } from '../../utils/container-membership';
import { labelFilterSuggestions, parseLabelFilter } from '../../utils/label-filter';
import AppIconButton from '../AppIconButton.vue';
import DataSortControl from '../DataSortControl.vue';
import DataTableColumnPicker from '../DataTableColumnPicker.vue';
import ContainerFilterSearch from './ContainerFilterSearch.vue';
import ContainerKindFilter from './ContainerKindFilter.vue';
import ContainerSavedSearches from './ContainerSavedSearches.vue';
import ContainerSelectionBar from './ContainerSelectionBar.vue';
import ContainersGroupedViews from './ContainersGroupedViews.vue';
import FleetUpdateProgressBanner from './FleetUpdateProgressBanner.vue';
import FleetDimensionsControls from './FleetDimensionsControls.vue';
import FleetBulkActionsToolbar from './FleetBulkActionsToolbar.vue';
import {
  type ContainersViewTemplateContext,
  useContainersViewTemplateContext,
} from './containersViewTemplateContext';

const props = defineProps<{ readSavedSearch?: () => ContainerSearchFilters }>();
const emit = defineEmits<{ applySavedSearch: [filters: ContainerSearchFilters] }>();
const templateContext: ContainersViewTemplateContext = useContainersViewTemplateContext();
const { t } = useI18n();

const {
  error,
  loading,
  containerViewMode,
  containerCardReflowForced,
  containerSortKey,
  containerSortAsc,
  tableColumns,
  showFilters,
  filteredContainers,
  containers,
  activeFilterCount,
  filterSearch,
  filterStatus,
  filterBouncer,
  filterRegistry,
  filterServer,
  filterStack,
  filterNetwork,
  setNetworkFilter,
  serverNames,
  filterKinds,
  filterHidePinned,
  clearFilters,
  allColumns,
  toggleColumn,
  visibleColumns,
  autoHiddenColumns,
  resetColumns,
  tt,
  groupByStack,
  groupByDependency,
  fleet,
  fleetBulk,
  rechecking,
  recheckAll,
  expandAllGroups,
  collapseAllGroups,
  allGroupsCollapsed,
  filterContainerIds,
  clearContainerIdsFilter,
} = templateContext;

// Only catalog entries with a labelKey are user-toggleable table columns (matches the
// picker's previous bespoke-popover filter — the icon column has no labelKey and is
// `required` besides).
// Cards are showing when the user toggled to them OR the width forced the reflow.
const inCardMode = computed(
  () => containerCardReflowForced.value || containerViewMode.value === 'cards',
);

// Card-mode sort options, hoisted into the filter bar (table mode sorts via headers).
const sortableColumns = computed(() =>
  tableColumns.value
    .filter((column) => column.sortable && !column.icon)
    .map((column) => ({ key: column.key, label: column.label })),
);

const pickerColumns = computed<PickerColumn[]>(() =>
  allColumns
    .filter((column) => column.labelKey)
    .map((column) => ({
      key: column.key,
      label: column.labelKey ? t(column.labelKey) : column.label,
      required: column.required,
    })),
);

// Picker-hidden (checkbox state): user choices only, NOT the width-driven auto-hidden set —
// a column the user still wants stays checked even when responsive sizing can't fit it right
// now. See pickerAutoHiddenColumnKeys below for how that auto-hidden case is surfaced instead
// of silently dropped (#display-honesty item 5).
const pickerHiddenColumnKeys = computed(() =>
  pickerColumns.value.filter((column) => !visibleColumns.value.has(column.key)).map((c) => c.key),
);

// Width-driven auto-hidden set, restricted to picker-eligible columns — passed to
// DataTableColumnPicker so it can annotate checked-but-not-actually-rendered rows and fold
// them into the "+N hidden" badge instead of staying silent about them.
const pickerAutoHiddenColumnKeys = computed(() => {
  const autoHidden = new Set(autoHiddenColumns.value.map((column) => column.key));
  return pickerColumns.value.filter((column) => autoHidden.has(column.key)).map((c) => c.key);
});

const kindKeyMap: Record<string, string> = {
  any: 'hasUpdate',
  version: 'versionUpdate',
  major: 'major',
  minor: 'minor',
  patch: 'patch',
  digest: 'digest',
  blocked: 'blocked',
};

function kindLabel(kind: string): string {
  return t(`containerComponents.listContent.${kindKeyMap[kind] ?? kind}`) || kind;
}

const kindOptions = computed(() =>
  Object.keys(kindKeyMap).map((value) => ({ value, label: kindLabel(value) })),
);

const searchBox = ref<{ focus(): void; reset(text?: string): void }>();
const content = (key: string) => t(`containerComponents.listContent.${key}`);
const dimension = (key: string) => t(`containerComponents.fleetDimensions.${key}`);

function choices(...values: string[]) {
  return values.map((value) => ({
    value,
    label: content(value === 'dockerhub' ? 'dockerHub' : value) || value,
  }));
}

const dropdowns = computed(() => [
  {
    key: 'status',
    label: dimension('status'),
    all: content('allStatuses'),
    model: filterStatus,
    chip: 'filterStatus',
    options: choices('running', 'stopped'),
  },
  {
    key: 'bouncer',
    label: content('bouncerField'),
    all: content('allBouncer'),
    model: filterBouncer,
    chip: 'filterBouncer',
    options: choices('safe', 'unsafe', 'blocked'),
  },
  {
    key: 'registry',
    label: dimension('registry'),
    all: content('allRegistries'),
    model: filterRegistry,
    chip: 'filterRegistry',
    options: choices('dockerhub', 'ghcr', 'custom'),
  },
  {
    key: 'server',
    label: content('serverField'),
    all: content('allHosts'),
    model: filterServer,
    chip: 'filterHost',
    options: serverNames.value.map((value) => ({ value, label: value })),
  },
]);

const fleetFields = computed(() => {
  if (!fleet) return [];
  const options = (items: typeof fleet.agentOptions.value) =>
    items.map((item) => ({ value: item.value, label: fleet.optionLabel(item, t) }));
  return [
    {
      key: 'agent',
      label: dimension('agent'),
      model: fleet.agent,
      options: options(fleet.agentOptions.value),
    },
    {
      key: 'endpoint',
      label: content('endpointField'),
      model: fleet.registry,
      options: options(fleet.registryOptions.value),
    },
    {
      key: 'tag',
      label: dimension('tagType'),
      model: fleet.tagType,
      options: FLEET_TAG_TYPES.slice(1).map((value) => ({ value, label: dimension(value) })),
    },
  ];
});

const namedOptions = (names: readonly string[]) =>
  [...new Set(names)]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b))
    .map((value) => ({ value, label: value }));

const membershipFields = computed(() => [
  {
    key: 'stack',
    label: content('stackField'),
    model: filterStack,
    options: namedOptions(
      containers.value.map((item) => getContainerStack(item, preferences.containers.manualGroups)),
    ),
  },
  {
    key: 'network',
    label: content('networkField'),
    model: filterNetwork,
    options: namedOptions(containers.value.flatMap((item) => getContainerNetworks(item) ?? [])),
  },
]);

const searchFields = computed(() =>
  [
    { key: 'kind', label: content('kindField'), options: kindOptions.value },
    ...dropdowns.value,
    ...fleetFields.value,
    ...membershipFields.value,
    {
      key: 'label',
      label: dimension('label'),
      options: (fleet ? labelFilterSuggestions(containers.value) : []).map((value) => ({
        value,
        label: value,
      })),
    },
    {
      key: 'pinned',
      label: content('pinnedField'),
      options: [{ value: 'hide', label: content('hidePinned') }],
    },
  ].filter((field) => field.options.length > 0),
);

function selectFilter(key: string, value: string) {
  if (key === 'kind') {
    if (!filterKinds.value.includes(value)) filterKinds.value = [...filterKinds.value, value];
  } else if (key === 'label' && fleet) {
    const filter = parseLabelFilter(value);
    fleet.labelMatch.value = filter.match;
    fleet.labelValue.value = filter.value;
    fleet.labelKey.value = filter.key;
  } else if (key === 'stack') {
    filterStack.value = value;
  } else if (key === 'network') {
    setNetworkFilter(value);
  } else if (key === 'pinned') {
    filterHidePinned.value = true;
  } else {
    const field = [...dropdowns.value, ...fleetFields.value].find((item) => item.key === key);
    if (field?.options.some((option) => option.value === value)) field.model.value = value;
  }
}

interface FilterChip {
  key: string;
  label: string;
  remove: () => void;
}

const activeFilterChips = computed(() => {
  const chips: FilterChip[] = [];
  for (const field of [...dropdowns.value, ...fleetFields.value]) {
    const value = field.model.value;
    if (value === 'all') continue;
    const label = field.options.find((item) => item.value === value)?.label ?? value;
    chips.push({
      key: field.key,
      label:
        'chip' in field
          ? t(`containerComponents.listContent.${field.chip}`, { value: label })
          : t('containerComponents.listContent.fieldValue', { field: field.label, value: label }),
      remove: () => {
        field.model.value = 'all';
      },
    });
  }
  for (const field of membershipFields.value) {
    const value = field.model.value;
    if (!value) continue;
    chips.push({
      key: field.key,
      label: t('containerComponents.listContent.fieldValue', { field: field.label, value }),
      remove: () => {
        if (field.key === 'network') setNetworkFilter('');
        else field.model.value = '';
      },
    });
  }
  for (const kind of filterKinds.value) {
    chips.push({
      key: `kind:${kind}`,
      label: t('containerComponents.listContent.filterKind', { value: kindLabel(kind) }),
      remove: () => {
        filterKinds.value = filterKinds.value.filter((selected) => selected !== kind);
      },
    });
  }
  if (filterHidePinned.value) {
    chips.push({
      key: 'pinned',
      label: content('filterHiddenPinned'),
      remove: () => {
        filterHidePinned.value = false;
      },
    });
  }
  if (fleet?.labelKey.value) {
    const key = fleet.labelKey.value;
    const match = fleet.labelMatch.value;
    chips.push({
      key: 'label',
      label: t('containerComponents.listContent.fieldValue', {
        field: dimension(match),
        value: match === 'equals' ? `${key}=${fleet.labelValue.value}` : key,
      }),
      remove: () => {
        fleet.labelKey.value = '';
      },
    });
  }
  return chips;
});

function removeChip(chip: FilterChip) {
  chip.remove();
  searchBox.value?.focus();
}

function applySavedSearch(filters: ContainerSearchFilters) {
  emit('applySavedSearch', filters);
  searchBox.value?.reset(filters.search);
}

function clearSearch() {
  clearFilters();
  searchBox.value?.reset();
}
</script>

<template>
  <div class="contents" data-test="containers-list-content">
    <div
      v-if="error"
      class="mb-3 px-3 py-2 text-2xs-plus dd-rounded"
      :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      {{ error }}
    </div>

    <div v-if="loading" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('containerComponents.listContent.loadingContainers') }}</div>

    <FleetUpdateProgressBanner />

    <DataFilterBar
      v-model="containerViewMode"
      v-model:showFilters="showFilters"
      :filtered-count="filteredContainers.length"
      :total-count="containers.length"
      :active-filter-count="activeFilterCount"
      :hide-view-toggle="containerCardReflowForced || !!$slots.alternate">
      <template v-if="!$slots.alternate && inCardMode && sortableColumns.length > 0" #sort>
        <DataSortControl
          :columns="sortableColumns"
          :sort-key="containerSortKey"
          :sort-asc="containerSortAsc"
          @update:sort-key="containerSortKey = $event"
          @update:sort-asc="containerSortAsc = $event" />
      </template>
      <template #filters>
        <FleetDimensionsControls v-if="fleet" :fleet="fleet" mode="filters" />
        <select v-for="field in dropdowns" :key="field.key" v-model="field.model.value"
          :aria-label="field.label"
          class="min-w-0 max-w-full px-2 py-1.5 dd-rounded text-2xs-plus font-semibold uppercase tracking-wide outline-none focus:ring-2 focus:ring-[var(--dd-secondary)] cursor-pointer dd-bg dd-text">
          <option value="all">{{ field.all }}</option>
          <option v-for="option in field.options" :key="option.value" :value="option.value">{{ option.label }}</option>
        </select>
        <ContainerKindFilter
          v-model="filterKinds"
          :options="kindOptions"
          :all-label="t('containerComponents.listContent.allContainers')" />
        <label
          class="flex items-center gap-1.5 px-2 py-1.5 dd-rounded text-2xs-plus font-semibold uppercase tracking-wide cursor-pointer dd-bg dd-text select-none"
          v-tooltip="t('containerComponents.listContent.hidePinnedTooltip')"
        >
          <input
            type="checkbox"
            v-model="filterHidePinned"
            class="accent-[var(--dd-secondary)]"
          />
          {{ t('containerComponents.listContent.hidePinned') }}
        </label>
      </template>
      <template #extra-buttons>
        <div class="flex min-w-0 grow basis-full flex-wrap items-center gap-2 max-md:order-first md:basis-[calc(100%-3.5rem)] md:flex-nowrap">
          <ContainerFilterSearch
            ref="searchBox"
            v-model="filterSearch"
            :fields="searchFields"
            :placeholder="content(activeFilterChips.length ? 'searchMore' : 'searchPlaceholder')"
            class="grow max-md:basis-full md:w-auto"
            @select="selectFilter">
            <span
              v-for="chip in activeFilterChips"
              :key="chip.key"
              class="inline-flex items-center gap-1 ps-2 dd-rounded text-2xs font-medium whitespace-nowrap dd-bg-elevated dd-text max-w-full min-w-0"
              data-test="active-filter-chip"
              :title="chip.label">
              <span class="truncate">{{ chip.label }}</span>
              <AppIconButton
                icon="xmark"
                size="toolbar"
                variant="plain"
                class="shrink-0"
                :aria-label="t('containerComponents.listContent.removeFilter', { value: chip.label })"
                data-test="active-filter-chip-remove"
                @click="removeChip(chip)" />
            </span>
            <template #clear>
              <AppButton
                v-if="activeFilterCount > 0 || filterSearch"
                size="xs"
                variant="muted"
                weight="medium"
                @click="clearSearch">
                {{ t('containerComponents.listContent.clearAll') }}
              </AppButton>
            </template>
          </ContainerFilterSearch>
          <ContainerSavedSearches v-if="props.readSavedSearch" :read-search="props.readSavedSearch"
            :can-save="activeFilterCount > 0 || !!filterSearch.trim()" @apply="applySavedSearch" />
        </div>
        <DataTableColumnPicker
          v-if="!$slots.alternate && containerViewMode === 'table'"
          :columns="pickerColumns"
          :hidden-keys="pickerHiddenColumnKeys"
          :auto-hidden-keys="pickerAutoHiddenColumnKeys"
          @toggle="toggleColumn"
          @reset="resetColumns" />
      </template>
      <template #left>
        <slot name="view-switch" />
        <FleetDimensionsControls v-if="fleet && !$slots.alternate" :fleet="fleet" mode="grouping" />
        <AppIconButton v-if="!$slots.alternate" icon="stack" size="sm" variant="secondary" class="shrink-0"
          :class="groupByStack ? 'dd-text dd-bg-elevated' : ''"
          :tooltip="tt(t('containerComponents.listContent.groupByStackTooltip'))"
          :aria-label="t('containerComponents.listContent.groupByStackTooltip')"
          @click="groupByStack = !groupByStack" />
        <AppIconButton v-if="!$slots.alternate" icon="network" size="sm" variant="secondary" class="shrink-0"
          :class="groupByDependency ? 'dd-text dd-bg-elevated' : ''"
          :tooltip="tt(t('containerComponents.listContent.groupByDependencyTooltip'))"
          :aria-label="t('containerComponents.listContent.groupByDependencyTooltip')"
          data-test="group-by-dependency"
          @click="groupByDependency = !groupByDependency" />
        <AppButton
          v-if="!$slots.alternate && (groupByStack || groupByDependency || (fleet && fleet.groupBy.value !== 'none'))"
          size="sm"
          variant="secondary"
          weight="semibold"
          class="uppercase tracking-wide"
          :data-test="allGroupsCollapsed ? 'expand-all-groups' : 'collapse-all-groups'"
          @click="allGroupsCollapsed ? expandAllGroups() : collapseAllGroups()">
          {{ allGroupsCollapsed ? t('containerComponents.listContent.expandAll') : t('containerComponents.listContent.collapseAll') }}
        </AppButton>
        <AppIconButton icon="restart" size="sm" variant="secondary" class="shrink-0"
          :class="rechecking ? 'dd-text-muted cursor-wait' : ''"
          :disabled="rechecking"
          :loading="rechecking"
          :tooltip="tt(t('containerComponents.listContent.recheckTooltip'))"
          :aria-label="t('containerComponents.listContent.recheckTooltip')"
          @click="recheckAll" />
      </template>
      <template #center>
        <div
          v-if="filterContainerIds.size > 0"
          class="inline-flex items-center gap-1.5 px-2 py-1 dd-rounded text-2xs font-medium"
          :style="{ backgroundColor: 'var(--dd-info-muted)', color: 'var(--dd-info-badge)' }">
          <span>{{ t('containerComponents.listContent.filteredContainers', { count: filterContainerIds.size }) }}</span>
          <AppIconButton
            icon="xmark"
            size="toolbar"
            variant="plain"
            class="-my-1 ml-1 dd-text-info hover:opacity-70"
            :aria-label="t('containerComponents.listContent.clearContainerIdFilter')"
            @click="clearContainerIdsFilter" />
        </div>
      </template>
    </DataFilterBar>

    <slot v-if="$slots.alternate" name="alternate" />
    <template v-else>
      <FleetBulkActionsToolbar v-if="fleetBulk" :actions="fleetBulk" />
      <ContainersGroupedViews />
      <ContainerSelectionBar />
    </template>
  </div>
</template>
