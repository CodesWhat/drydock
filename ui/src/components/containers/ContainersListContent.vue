<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { PickerColumn } from '../../composables/useViewColumnVisibility';
import AppIconButton from '../AppIconButton.vue';
import DataSortControl from '../DataSortControl.vue';
import DataTableColumnPicker from '../DataTableColumnPicker.vue';
import ContainerKindFilter from './ContainerKindFilter.vue';
import ContainerSelectionBar from './ContainerSelectionBar.vue';
import ContainersGroupedViews from './ContainersGroupedViews.vue';
import FleetUpdateProgressBanner from './FleetUpdateProgressBanner.vue';
import FleetDimensionsControls from './FleetDimensionsControls.vue';
import FleetBulkActionsToolbar from './FleetBulkActionsToolbar.vue';
import {
  type ContainersViewTemplateContext,
  useContainersViewTemplateContext,
} from './containersViewTemplateContext';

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

function removeKind(kind: string) {
  filterKinds.value = filterKinds.value.filter((selected) => selected !== kind);
}

interface FilterChip {
  label: string;
  /** Set on chips the user can dismiss individually. */
  remove?: () => void;
}

const activeFilterChips = computed(() => {
  const chips: FilterChip[] = [];
  const searchValue = filterSearch.value.trim();

  if (searchValue !== '') {
    chips.push({
      label: t('containerComponents.listContent.filterSearch', { value: searchValue }),
    });
  }
  if (filterStatus.value !== 'all') {
    const statusLabel =
      t(`containerComponents.listContent.${filterStatus.value}`) || filterStatus.value;
    chips.push({
      label: t('containerComponents.listContent.filterStatus', { value: statusLabel }),
    });
  }
  if (filterBouncer.value !== 'all') {
    const bouncerLabel =
      t(`containerComponents.listContent.${filterBouncer.value}`) || filterBouncer.value;
    chips.push({
      label: t('containerComponents.listContent.filterBouncer', { value: bouncerLabel }),
    });
  }
  if (filterRegistry.value !== 'all') {
    const registryKey =
      filterRegistry.value === 'dockerhub'
        ? 'dockerHub'
        : filterRegistry.value === 'ghcr'
          ? 'ghcr'
          : 'custom';
    const registryLabel =
      t(`containerComponents.listContent.${registryKey}`) || filterRegistry.value;
    chips.push({
      label: t('containerComponents.listContent.filterRegistry', { value: registryLabel }),
    });
  }
  if (filterServer.value !== 'all') {
    chips.push({
      label: t('containerComponents.listContent.filterHost', { value: filterServer.value }),
    });
  }
  for (const kind of filterKinds.value) {
    chips.push({
      label: t('containerComponents.listContent.filterKind', { value: kindLabel(kind) }),
      remove: () => removeKind(kind),
    });
  }
  if (filterHidePinned.value) {
    chips.push({ label: t('containerComponents.listContent.filterHiddenPinned') });
  }

  return chips;
});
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
      :hide-view-toggle="containerCardReflowForced">
      <template v-if="inCardMode && sortableColumns.length > 0" #sort>
        <DataSortControl
          :columns="sortableColumns"
          :sort-key="containerSortKey"
          :sort-asc="containerSortAsc"
          @update:sort-key="containerSortKey = $event"
          @update:sort-asc="containerSortAsc = $event" />
      </template>
      <template #filters>
        <FleetDimensionsControls v-if="fleet" :fleet="fleet" mode="filters" />
        <input
          v-model="filterSearch"
          type="text"
          :placeholder="t('containerComponents.listContent.searchPlaceholder')"
          class="flex-1 min-w-[140px] max-w-[260px] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
        <select
          v-model="filterStatus"
          class="px-2 py-1.5 dd-rounded text-2xs-plus font-semibold uppercase tracking-wide outline-none cursor-pointer dd-bg dd-text">
          <option value="all">{{ t('containerComponents.listContent.allStatuses') }}</option>
          <option value="running">{{ t('containerComponents.listContent.running') }}</option>
          <option value="stopped">{{ t('containerComponents.listContent.stopped') }}</option>
        </select>
        <select
          v-model="filterBouncer"
          class="px-2 py-1.5 dd-rounded text-2xs-plus font-semibold uppercase tracking-wide outline-none cursor-pointer dd-bg dd-text">
          <option value="all">{{ t('containerComponents.listContent.allBouncer') }}</option>
          <option value="safe">{{ t('containerComponents.listContent.safe') }}</option>
          <option value="unsafe">{{ t('containerComponents.listContent.unsafe') }}</option>
          <option value="blocked">{{ t('containerComponents.listContent.blocked') }}</option>
        </select>
        <select
          v-model="filterRegistry"
          class="px-2 py-1.5 dd-rounded text-2xs-plus font-semibold uppercase tracking-wide outline-none cursor-pointer dd-bg dd-text">
          <option value="all">{{ t('containerComponents.listContent.allRegistries') }}</option>
          <option value="dockerhub">{{ t('containerComponents.listContent.dockerHub') }}</option>
          <option value="ghcr">{{ t('containerComponents.listContent.ghcr') }}</option>
          <option value="custom">{{ t('containerComponents.listContent.custom') }}</option>
        </select>
        <select
          v-model="filterServer"
          class="px-2 py-1.5 dd-rounded text-2xs-plus font-semibold uppercase tracking-wide outline-none cursor-pointer dd-bg dd-text">
          <option value="all">{{ t('containerComponents.listContent.allHosts') }}</option>
          <option v-for="serverName in serverNames" :key="serverName" :value="serverName">
            {{ serverName }}
          </option>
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
        <AppButton
          v-if="activeFilterCount > 0 || filterSearch"
          size="xs"
          variant="muted"
          weight="medium"
          @click="clearFilters">
          {{ t('containerComponents.listContent.clearAll') }}
        </AppButton>
      </template>
      <template #extra-buttons>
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
        <FleetDimensionsControls v-if="fleet" :fleet="fleet" mode="grouping" />
        <AppIconButton icon="stack" size="sm" variant="secondary" class="shrink-0"
          :class="groupByStack ? 'dd-text dd-bg-elevated' : ''"
          :tooltip="tt(t('containerComponents.listContent.groupByStackTooltip'))"
          :aria-label="t('containerComponents.listContent.groupByStackTooltip')"
          @click="groupByStack = !groupByStack" />
        <AppIconButton icon="network" size="sm" variant="secondary" class="shrink-0"
          :class="groupByDependency ? 'dd-text dd-bg-elevated' : ''"
          :tooltip="tt(t('containerComponents.listContent.groupByDependencyTooltip'))"
          :aria-label="t('containerComponents.listContent.groupByDependencyTooltip')"
          data-test="group-by-dependency"
          @click="groupByDependency = !groupByDependency" />
        <AppButton
          v-if="groupByStack || groupByDependency || (fleet && fleet.groupBy.value !== 'none')"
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
        <div
          v-else-if="!showFilters && activeFilterChips.length > 0"
          class="flex flex-wrap items-center gap-1.5 min-w-0"
        >
          <span
            class="text-3xs font-bold uppercase tracking-[0.22em] dd-text-muted"
          >
            {{ t('containerComponents.listContent.filtersLabel') }}
          </span>
          <span
            v-for="chip in activeFilterChips"
            :key="chip.label"
            class="inline-flex items-center gap-1 px-2 py-1 dd-rounded text-2xs font-medium whitespace-nowrap dd-bg-elevated dd-text max-w-[240px]"
            data-test="active-filter-chip"
            v-tooltip.top="chip.label"
          >
            <span class="truncate">{{ chip.label }}</span>
            <AppIconButton
              v-if="chip.remove"
              icon="xmark"
              size="toolbar"
              variant="plain"
              class="-my-1 hover:opacity-70"
              :aria-label="t('containerComponents.listContent.removeFilter', { value: chip.label })"
              data-test="active-filter-chip-remove"
              @click="chip.remove" />
          </span>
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
