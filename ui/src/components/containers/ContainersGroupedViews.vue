<script setup lang="ts">
import { computed, onScopeDispose, ref, watch, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import { useEventStreamStore } from '@/stores/eventStream';
import { useOperationStore } from '@/stores/operations';
import AppBadge from '../AppBadge.vue';
import AppIconButton from '../AppIconButton.vue';
import AppSplitButton from '../AppSplitButton.vue';
import DataTable from '../DataTable.vue';
import type { ContainersViewRenderGroup } from './containersViewTemplateContext';
import { useContainersViewTemplateContext } from './containersViewTemplateContext';
import { useContainerSelection } from '../../composables/useContainerSelection';
import { useDependencyGraph } from '../../composables/useDependencyGraph';
import { useUpdateBatches } from '../../composables/useUpdateBatches';
import { getContainerViewKey } from '../../utils/container-view-key';
import { getDependencyComponentIds } from '../../utils/dependency-graph-view';
import {
  getUpdateInProgressPhaseLabelKey,
  UPDATE_IN_PROGRESS_PHASE_I18N,
} from '../../utils/container-update';
import { formatShortDigest, getDigestDelta } from '../../utils/digest-format';
import { formatUptimeFromIso } from '../../utils/uptime';
import { updateInsightColor } from '../../utils/display';
import { toneFillColor } from '../../utils/tone-fill';
import { useNow } from '../../composables/useNow';
import { formatLiftCountdown } from '../../composables/useUpdateStatus';
import { useColumnVisibility } from '../../composables/useColumnVisibility';
import {
  getPrimaryHardBlocker,
  getPrimarySoftBlocker,
  hasRawUpdateCandidate,
  updateButtonState,
  type UpdateButtonState,
} from '../../utils/update-eligibility';
import { getUpdateKindLabel as resolveUpdateKindLabel } from '../../utils/update-kind-labels';
import type { Container } from '../../types/container';
import SuggestedTagBadge from './SuggestedTagBadge.vue';
import ContainerDependencyRow from './ContainerDependencyRow.vue';
import ContainerLinkActions from './ContainerLinkActions.vue';
import ContainerPortEntry from './ContainerPortEntry.vue';
import ContainersGroupHeader from './ContainersGroupHeader.vue';
import BaseImageUpdateBadge from './BaseImageUpdateBadge.vue';
import NoUpdateReasonBadge from './NoUpdateReasonBadge.vue';
import { registryLookup } from './registry-link';
import { enrichContainerPorts } from '../../utils/ports';
import { useAgentHosts } from '../../composables/useAgentHosts';

const {
  filteredContainers,
  renderGroups,
  groupByStack,
  groupByDependency,
  fleet,
  containerViewMode,
  containerCardReflowForced,
  toggleGroupCollapse,
  collapsedGroups,
  containerActionsEnabled,
  containerActionsDisabledReason,
  isContainerUpdateInProgress,
  isContainerUpdateQueued,
  isContainerScanInProgress,
  isContainerRowLocked,
  updateAllInGroup,
  tt,
  tableColumns,
  hiddenColumnKeys,
  containerSortKey,
  containerSortAsc,
  selectedContainer,
  isCompact,
  selectContainer,
  activeDetailTab,
  tableActionStyle,
  openActionsMenu,
  toggleActionsMenu,
  openContainerGroupDialog,
  cancelUpdate,
  confirmUpdate,
  confirmStop,
  startContainer,
  confirmRestart,
  recheckContainer,
  scanContainer,
  confirmForceUpdate,
  confirmDependencyGroupUpdate,
  skipUpdate,
  closeActionsMenu,
  confirmDelete,
  displayContainers,
  actionsMenuStyle,
  updateKindColor,
  hasRegistryError,
  registryErrorTooltip,
  containerPolicyTooltip,
  getContainerListPolicyState,
  parseServer,
  registryLabel,
  activeFilterCount,
  filterSearch,
  clearFilters,
  error,
  containers,
  loading,
  updateMode: configuredUpdateMode,
} = useContainersViewTemplateContext();
const updateMode = computed(() => configuredUpdateMode?.value ?? 'manual');
const { adjacency, isExpanded, toggleExpanded } = useDependencyGraph();
const { isSelected, toggle, selectAllVisible, clearVisible, selectAllState, pruneTo } =
  useContainerSelection();
const { visibleColumns } = useColumnVisibility();
// useNow watches its switch synchronously. Batch the fleet scan so a burst
// of patches only checks countdown eligibility once before the next render.
const needsClock = ref(false);
watchEffect(() => {
  needsClock.value =
    visibleColumns.value.has('uptime') ||
    containerViewMode.value === 'cards' ||
    displayContainers.value.some((c) => Boolean(getContainerListPolicyState(c).liftableAt));
});
const nowMs = useNow(30_000, needsClock);
const { t, te, locale } = useI18n();
const operationStore = useOperationStore();
const { resolveHost } = useAgentHosts();

function getMaturityCountdownLabel(c: Container): string | undefined {
  const liftableAt = getContainerListPolicyState(c).liftableAt;
  return liftableAt ? formatLiftCountdown(liftableAt, nowMs.value) : undefined;
}

function getEnrichedPorts(c: Container) {
  return enrichContainerPorts(
    // Only called once the templates have seen a non-empty `c.details.ports`.
    c.details.ports,
    c.portLabel,
    resolveHost(c.agent, window.location.hostname),
  );
}
const { batches, clearBatch, getBatch, incrementSucceeded, incrementFailed } = useUpdateBatches();
const eventStream = useEventStreamStore();

const openActionsContainer = computed(() =>
  openActionsMenu.value
    ? (displayContainers.value.find((container) => container.id === openActionsMenu.value) ?? null)
    : null,
);
const resourcesHidden = computed(
  () =>
    containerViewMode.value === 'table' &&
    !containerCardReflowForced.value &&
    hiddenColumnKeys.value.includes('links'),
);
const openActionsContainerHasResources = computed(() => {
  const container = openActionsContainer.value;
  if (!container) return false;
  return Boolean(
    container.sourceRepo?.trim() ||
      container.releaseNotes ||
      container.currentReleaseNotes ||
      container.releaseLink?.trim() ||
      container.links ||
      registryLookup(container.registry, container.registryName, container.registryUrl),
  );
});

type DisplayContainer = (typeof displayContainers.value)[number];

interface GroupHeaderTableRow {
  __rowType: 'group';
  __rowKey: string;
  group: ContainersViewRenderGroup;
  isFirst: boolean;
}

type ContainerTableRow = DisplayContainer & {
  __rowType: 'container';
  __rowKey: string;
  __groupKey: string;
  __source: DisplayContainer;
};

interface DependencyTableRow {
  __rowType: 'dependency';
  __rowKey: string;
  container: DisplayContainer;
}

type GroupedTableRow = GroupHeaderTableRow | ContainerTableRow | DependencyTableRow;

function isGroupHeaderTableRow(row: GroupedTableRow): row is GroupHeaderTableRow {
  return row.__rowType === 'group';
}

function isContainerTableRow(row: GroupedTableRow): row is ContainerTableRow {
  return row.__rowType === 'container';
}

function isDependencyTableRow(row: GroupedTableRow): row is DependencyTableRow {
  return row.__rowType === 'dependency';
}

// Build the row using the container as a prototype so field reads (c.name,
// c.image, ...) fall through to the live container — no spread snapshot that
// would go stale when applyContainerPatch mutates the container in place. The
// only own properties on the row are the meta fields (__rowType/__rowKey/
// __groupKey/__source) plus the Vue key computed from the container view key.
// Rows are memoized by container reference so unchanged rows keep identity
// across recomputes, preserving slot-prop identity for cell templates.
const containerTableRowCache = new WeakMap<DisplayContainer, ContainerTableRow>();

function makeContainerTableRow(container: DisplayContainer, groupKey: string): ContainerTableRow {
  const cached = containerTableRowCache.get(container);
  if (cached && cached.__groupKey === groupKey) {
    return cached;
  }
  const row = Object.create(container as object) as ContainerTableRow;
  row.__rowType = 'container';
  row.__rowKey = getContainerViewKey(container);
  row.__groupKey = groupKey;
  row.__source = container;
  containerTableRowCache.set(container, row);
  return row;
}

// Dependency rows are rebuilt fresh every time (never cached in the
// WeakMap above) — they're cheap, presentational-only, and their content
// (parent/child names, cycle membership) comes from the dependency graph
// singleton rather than the container itself, so there's no staleness risk
// to guard against by memoizing on the container reference.
function makeDependencyTableRow(container: DisplayContainer): DependencyTableRow {
  return {
    __rowType: 'dependency',
    __rowKey: `dependency:${getContainerViewKey(container)}`,
    container,
  };
}

function pushContainerRow(rows: GroupedTableRow[], container: DisplayContainer, groupKey: string) {
  rows.push(makeContainerTableRow(container, groupKey));
  if (isExpanded(container.id)) {
    rows.push(makeDependencyTableRow(container));
  }
}

const isGrouped = computed(
  () => groupByStack.value || groupByDependency.value || (fleet && fleet.groupBy.value !== 'none'),
);

// Indent level per container id, only populated in the dependency view.
const dependencyDepthById = computed(() => {
  const depths = new Map<string, number>();
  if (groupByDependency.value) {
    for (const group of renderGroups.value) {
      for (const [id, depth] of Object.entries(group.dependencyDepths ?? {})) {
        depths.set(id, depth);
      }
    }
  }
  return depths;
});

function getNameIndent(containerId: string) {
  const depth = dependencyDepthById.value.get(containerId) ?? 0;
  return depth > 0 ? { paddingInlineStart: `${depth * 1.25}rem` } : undefined;
}

// What the current filter leaves visible. The chain update still covers the
// whole connected chain, so the confirmation labels members outside this set.
const shownContainerIds = computed(
  () => new Set(displayContainers.value.map((container) => container.id)),
);

// A dependency-view group updates as a chain (previewed, wave-ordered, confirmed);
// every other group keeps the plain bulk update.
function handleGroupUpdateAll(group: ContainersViewRenderGroup) {
  if (group.dependencyRootId) {
    const root = group.containers.find((container) => container.id === group.dependencyRootId);
    if (root) {
      confirmDependencyGroupUpdate(root, shownContainerIds.value);
      return;
    }
  }
  updateAllInGroup(group);
}

const tableRows = computed<GroupedTableRow[]>(() => {
  if (!isGrouped.value) {
    const flat = renderGroups.value[0]?.containers ?? displayContainers.value;
    const rows: GroupedTableRow[] = [];
    flat.forEach((container) => pushContainerRow(rows, container, '__flat__'));
    return rows;
  }

  const rows: GroupedTableRow[] = [];
  renderGroups.value.forEach((group, index) => {
    rows.push({
      __rowType: 'group',
      __rowKey: `group:${group.key}`,
      group,
      isFirst: index === 0,
    });
    if (!collapsedGroups.value.has(group.key)) {
      group.containers.forEach((container) => pushContainerRow(rows, container, group.key));
    }
  });
  return rows;
});

const selectedContainerKey = computed(() =>
  selectedContainer.value ? getContainerViewKey(selectedContainer.value) : null,
);

// Selection (roadmap 6.1.1), pruned to the currently visible/filtered set so a
// selection made under one filter doesn't silently keep dispatching against
// rows a later filter change has hidden.
const visibleIds = computed(() => filteredContainers.value.map((c) => c.id));
watch(visibleIds, (ids) => pruneTo(ids));

const selectAllIconRef = ref<HTMLInputElement | null>(null);
watchEffect(() => {
  const el = selectAllIconRef.value;
  if (!el) {
    return;
  }
  el.indeterminate = selectAllState(visibleIds.value) === 'some';
});

function toggleSelectAllVisible() {
  if (selectAllState(visibleIds.value) === 'all') {
    clearVisible(visibleIds.value);
  } else {
    selectAllVisible(visibleIds.value);
  }
}

function isContainerUpdating(container: DisplayContainer) {
  return isContainerUpdateInProgress(container);
}

function isContainerQueued(container: DisplayContainer) {
  return isContainerUpdateQueued(container);
}

function isContainerScanning(container: DisplayContainer) {
  return isContainerScanInProgress(container);
}

function isRowLocked(container: DisplayContainer) {
  return isContainerRowLocked(container);
}

function isUpdateHardBlocked(container: Pick<Container, 'updateEligibility'>) {
  return getPrimaryHardBlocker(container.updateEligibility) !== undefined;
}

function getUpdateHardBlockerMessage(container: Pick<Container, 'updateEligibility'>) {
  return (
    getPrimaryHardBlocker(container.updateEligibility)?.message ??
    t('containerComponents.groupedViews.blockedTooltip')
  );
}

function blockedUpdateTooltip(container: {
  newTag?: string | null;
  updateBouncer?: string;
  updateSecuritySummary?: { critical?: number; high?: number };
  updateEligibility?: Container['updateEligibility'];
}) {
  const hardBlocker = getPrimaryHardBlocker(container.updateEligibility);
  if (hardBlocker) {
    return hardBlocker.message;
  }
  const tag = container.newTag ?? 'update';
  const summary = container.updateSecuritySummary;
  const critical = summary?.critical ?? 0;
  if (critical > 0) {
    const key =
      critical === 1
        ? 'containerComponents.groupedViews.blockedTagWithCriticals'
        : 'containerComponents.groupedViews.blockedTagWithCriticalsCVEs';
    return t(key, { tag, count: critical });
  }
  return t('containerComponents.groupedViews.blockedTag', { tag });
}

function canCancelUpdate(c: Container): boolean {
  const operation = operationStore.getOperationForContainer(c);
  const status = operation?.status;
  return (status === 'queued' || status === 'in-progress') && Boolean(operation?.id);
}

function getInProgressBadgeLabel(c: Container): string {
  const labelKey = getUpdateInProgressPhaseLabelKey(
    operationStore.getOperationForContainer(c)?.phase,
  );
  return t(UPDATE_IN_PROGRESS_PHASE_I18N[labelKey]);
}

function updateBtnState(c: DisplayContainer): UpdateButtonState {
  return updateButtonState(
    c.updateEligibility,
    hasRawUpdateCandidate(c),
    isContainerUpdateInProgress(c) || isContainerUpdateQueued(c),
    updateMode.value,
  );
}

function updateBtnTooltip(c: DisplayContainer): string {
  const state = updateBtnState(c);
  if (state === 'hard') return blockedUpdateTooltip(c);
  if (state === 'soft') {
    const soft = getPrimarySoftBlocker(c.updateEligibility);
    return soft
      ? t('containerComponents.groupedViews.manualUpdateOnlyWithMessage', { message: soft.message })
      : t('containerComponents.groupedViews.manualUpdateOnly');
  }
  return t('containerComponents.groupedViews.updateBtnTooltipDefault');
}

function getGroupActiveUpdateCount(group: ContainersViewRenderGroup) {
  return group.containers.filter((container) => {
    return isContainerUpdating(container) || isContainerQueued(container);
  }).length;
}

function isGroupUpdateInProgress(group: ContainersViewRenderGroup) {
  return getGroupActiveUpdateCount(group) > 0;
}

function getGroupFrozenTotal(group: ContainersViewRenderGroup) {
  return getBatch(group.key)?.frozenTotal;
}

function getGroupDoneCount(group: ContainersViewRenderGroup) {
  const batch = getBatch(group.key);
  if (!batch) {
    return undefined;
  }

  return batch.succeededCount + batch.failedCount;
}

function localizeStatus(status: string | undefined): string {
  if (!status) return t('common.unknown');
  const key = `containersView.status.${status}`;
  return te(key) ? t(key) : status;
}

function getContainerStatusLabel(container: DisplayContainer) {
  if (isContainerScanning(container)) {
    return t('containerComponents.groupedViews.statusScanning');
  }
  if (isContainerUpdating(container)) {
    return getInProgressBadgeLabel(container);
  }
  if (isContainerQueued(container)) {
    return t('containerComponents.groupedViews.statusQueued');
  }
  return localizeStatus(container.status);
}

function getContainerStatusIcon(container: DisplayContainer) {
  if (isContainerScanning(container)) {
    return 'spinner';
  }
  if (isContainerUpdating(container)) {
    return 'spinner';
  }
  if (isContainerQueued(container)) {
    return 'clock';
  }
  return container.status === 'running' ? 'play' : 'stop';
}

function getContainerStatusIconStyle(container: DisplayContainer) {
  if (isContainerScanning(container)) {
    return { color: 'var(--dd-text-muted)' };
  }
  if (isContainerUpdating(container)) {
    return { color: 'var(--dd-warning-text)' };
  }
  if (isContainerQueued(container)) {
    return { color: 'var(--dd-text-muted)' };
  }
  return {
    color: container.status === 'running' ? 'var(--dd-success-text)' : 'var(--dd-danger-text)',
  };
}

function getContainerStatusColor(container: DisplayContainer) {
  return getContainerStatusIconStyle(container).color;
}

function getUpdateKindLabel(kind: Container['updateKind']): string {
  return resolveUpdateKindLabel(kind, t);
}

function updateInsightTooltip(insight: Container['updateInsight']): string {
  if (!insight) return '';
  return t('containerComponents.updateInsight.tooltip', { tag: insight.tag });
}

function getContainerUpdateStateLabel(container: DisplayContainer) {
  if (container.updateKind) {
    return getUpdateKindLabel(container.updateKind);
  }
  if (getContainerListPolicyState(container).skipped) {
    return t('containerComponents.groupedViews.skippedLabel');
  }
  if (container.updateInsight) {
    return getUpdateKindLabel(container.updateInsight.kind);
  }
  return t('containerComponents.groupedViews.currentLabel');
}

function getContainerUpdateStateColor(container: DisplayContainer) {
  if (container.updateKind) {
    return updateKindColor(container.updateKind).text;
  }
  if (getContainerListPolicyState(container).skipped) {
    return 'var(--dd-warning-text)';
  }
  if (container.updateInsight) {
    return updateInsightColor().text;
  }
  return 'var(--dd-success-text)';
}

function getContainerUpdateStateTooltip(container: DisplayContainer) {
  if (container.updateKind) {
    if (container.updateKind === 'digest') {
      return t('containerComponents.groupedViews.imageUpdateTooltip', {
        tag: container.currentTag,
      });
    }
    return container.updateMaturityTooltip || getUpdateKindLabel(container.updateKind);
  }
  if (getContainerListPolicyState(container).skipped) {
    return containerPolicyTooltip(container, 'skipped');
  }
  if (container.updateInsight) return updateInsightTooltip(container.updateInsight);
  return t('containerComponents.groupedViews.upToDateTooltip');
}

function isTableRowFullWidth(row: GroupedTableRow) {
  return isGroupHeaderTableRow(row) || isDependencyTableRow(row);
}

function isTableRowInteractive(row: GroupedTableRow) {
  return isContainerTableRow(row);
}

function tableRowClass(row: GroupedTableRow) {
  if (!isContainerTableRow(row)) {
    return '';
  }
  if (isRowLocked(row)) {
    return 'dd-row-updating pointer-events-none';
  }
  if (isContainerScanning(row.__source)) {
    return 'dd-row-scanning';
  }
  return '';
}

function getTableRowKey(row: GroupedTableRow) {
  return row.__rowKey;
}

function selectTableRow(row: GroupedTableRow) {
  if (!isContainerTableRow(row)) {
    return;
  }
  selectContainer(row.__source);
}

// Timers for the display-hold window: keyed by groupKey, hold for ~1500ms
// at "Y of Y done" before clearing so the user can see the final count.
const batchClearTimers = new Map<string, ReturnType<typeof setTimeout>>();

watchEffect(() => {
  batches.value;
  renderGroups.value.forEach((group) => {
    const batch = getBatch(group.key);
    if (!batch) {
      return;
    }
    const done = batch.succeededCount + batch.failedCount;
    if (done >= batch.frozenTotal) {
      // All terminal events received — start/reset the display-hold timer.
      if (!batchClearTimers.has(group.key)) {
        const timer = setTimeout(() => {
          batchClearTimers.delete(group.key);
          clearBatch(group.key);
        }, 1500);
        batchClearTimers.set(group.key, timer);
      }
    }
  });
});

// Resolve a groupKey for a given containerId by searching the current renderGroups.
function resolveGroupKeyForContainer(containerId: string): string | undefined {
  for (const group of renderGroups.value) {
    if (group.containers.some((c: { id?: string }) => c.id === containerId)) {
      return group.key;
    }
  }
  return undefined;
}

// Subscribe to per-container terminal events to tick the live counter.
// Only per-container terminal events tick the counter. batch-update-completed
// is deliberately not subscribed: the operations store records it as a batch
// summary and never touches these display batches, so ticking on it as well
// would count every container twice.
function onUpdateApplied(payload: unknown) {
  if (!payload || typeof payload !== 'object') return;
  const containerId = (payload as Record<string, unknown>).containerId;
  if (typeof containerId !== 'string' || !containerId) return;
  const groupKey = resolveGroupKeyForContainer(containerId);
  if (!groupKey || !getBatch(groupKey)) return;
  incrementSucceeded(groupKey);
}

function onUpdateFailed(payload: unknown) {
  if (!payload || typeof payload !== 'object') return;
  const containerId = (payload as Record<string, unknown>).containerId;
  if (typeof containerId !== 'string' || !containerId) return;
  const groupKey = resolveGroupKeyForContainer(containerId);
  if (!groupKey || !getBatch(groupKey)) return;
  incrementFailed(groupKey);
}

const unsubscribeEventStream = [
  eventStream.subscribe('update-applied', onUpdateApplied),
  eventStream.subscribe('update-failed', onUpdateFailed),
];

// Clean up timers and event subscriptions when the component is torn down.
onScopeDispose(() => {
  for (const timer of batchClearTimers.values()) {
    clearTimeout(timer);
  }
  batchClearTimers.clear();
  for (const unsubscribe of unsubscribeEventStream) {
    unsubscribe();
  }
});
</script>

<template>
  <div data-test="containers-grouped-views">
    <!-- GROUPED / FLAT CONTAINER VIEWS -->
    <template v-if="filteredContainers.length > 0">
      <!-- @vue-generic {GroupedTableRow} -->
      <DataTable
        class="inventory-list"
        :columns="tableColumns"
        :hidden-column-keys="hiddenColumnKeys"
        storage-key="containers"
        :fixed-layout="true"
        :rows="tableRows"
        :row-key="getTableRowKey"
        :sort-key="containerSortKey"
        :sort-asc="containerSortAsc"
        :selected-key="selectedContainerKey"
        :show-actions="true"
        actions-width="180px"
        :virtual-scroll="false"
        :prefer-cards="containerViewMode === 'cards'"
        :hoist-card-sort="containerCardReflowForced || containerViewMode === 'cards'"
        :full-width-row="isTableRowFullWidth"
        :row-interactive="isTableRowInteractive"
        :row-class="tableRowClass"
        @update:sort-key="containerSortKey = $event"
        @update:sort-asc="containerSortAsc = $event"
        @update:card-reflow-forced="containerCardReflowForced = $event"
        @row-click="selectTableRow($event)"
      >
        <template #full-row="{ row }">
          <ContainersGroupHeader
            v-if="isGroupHeaderTableRow(row)"
            :group="row.group"
            :is-first="row.isFirst"
            :collapsed="collapsedGroups.has(row.group.key)"
            :container-actions-enabled="containerActionsEnabled"
            :container-actions-disabled-reason="containerActionsDisabledReason"
            :in-progress="isGroupUpdateInProgress(row.group)"
            :frozen-total="getGroupFrozenTotal(row.group)"
            :done-count="getGroupDoneCount(row.group)"
            :tt="tt"
            :show-update-controls="updateMode !== 'notify'"
            :show-update-all="!fleet || fleet.groupBy.value === 'none'"
            @toggle="toggleGroupCollapse"
            @update-all="handleGroupUpdateAll($event)"
          />
          <ContainerDependencyRow
            v-else-if="isDependencyTableRow(row)"
            :container="row.container"
            :adjacency="adjacency"
            :cycle="adjacency.cycleMemberIds.has(row.container.id)"
            :group-size="getDependencyComponentIds(adjacency, row.container.id).size"
            :container-actions-enabled="containerActionsEnabled"
            @update-group="confirmDependencyGroupUpdate($event, shownContainerIds)"
          />
        </template>
        <template v-if="containerActionsEnabled" #header-icon>
          <div class="inventory-icon">
            <input
              ref="selectAllIconRef"
              type="checkbox"
              :checked="selectAllState(visibleIds) === 'all'"
              :aria-label="t('containerComponents.selection.selectAll')"
              data-test="container-select-all"
              class="size-[16px] accent-[var(--dd-secondary)]"
              @click.stop="toggleSelectAllVisible"
            />
          </div>
        </template>
        <!-- Container icon (own column) -->
        <template #cell-icon="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div
            v-if="isContainerScanning(c) || isContainerUpdating(c) || isContainerQueued(c)"
            class="dd-row-overlay absolute inset-0 flex items-center justify-center pointer-events-none z-10"
          >
            <div
              class="flex items-center gap-2 px-4 py-1.5 dd-rounded text-2xs-plus font-bold uppercase tracking-wider shadow-lg"
              :style="{
                backgroundColor: 'var(--dd-bg-elevated)',
                border: '1px solid var(--dd-border)',
                color: 'var(--dd-text)',
              }"
            >
              <AppIcon
                :name="isContainerQueued(c) && !isContainerUpdating(c) && !isContainerScanning(c) ? 'clock' : 'spinner'"
                :size="14"
                :class="isContainerQueued(c) && !isContainerUpdating(c) && !isContainerScanning(c) ? '' : 'dd-spin'"
              />
              <span>{{ isContainerQueued(c) && !isContainerUpdating(c) && !isContainerScanning(c) ? t('containerComponents.groupedViews.statusQueued') : isContainerScanning(c) && !isContainerUpdating(c) ? t('containerComponents.groupedViews.statusScanning') : getInProgressBadgeLabel(c) }}</span>
            </div>
          </div>
          <div :class="containerActionsEnabled ? 'inventory-icon' : 'flex justify-center'">
            <input
              v-if="containerActionsEnabled"
              type="checkbox"
              :checked="isSelected(c.id)"
              :aria-label="t('containerComponents.selection.selectRow', { name: c.name })"
              data-test="container-select"
              class="size-[16px] z-20 accent-[var(--dd-secondary)]"
              @click.stop="toggle(c.id)"
              @keydown.enter.stop
              @keydown.space.stop
            />
            <ContainerIcon :icon="c.icon" :size="32" />
          </div>
          </template>
        </template>

        <!-- Container name + image (+ compact actions & badges) -->
        <template #cell-name="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div class="min-w-0" :style="getNameIndent(c.id)" data-test="container-name-cell">
              <div class="flex items-center gap-2">
                <AppIconButton
                  v-if="c.dependencyCount || c.dependentCount"
                  :icon="isExpanded(c.id) ? 'chevron-down' : 'chevron-right'"
                  size="xs"
                  variant="muted"
                  class="shrink-0"
                  :aria-label="t('containerComponents.dependencyGraph.toggle')"
                  :aria-expanded="isExpanded(c.id)"
                  data-test="container-dependency-toggle"
                  @click.stop="toggleExpanded(c.id)"
                />
                <div class="font-medium truncate dd-text flex-1">{{ c.name }}</div>
                <AppBadge
                  v-if="c.dependencyCount"
                  tone="neutral"
                  size="xs"
                  class="shrink-0"
                  data-test="container-dependency-count"
                >
                  {{ t('containerComponents.dependencyGraph.dependsOnCount', { count: c.dependencyCount }) }}
                </AppBadge>
                <AppBadge
                  v-if="c.dependentCount"
                  tone="info"
                  size="xs"
                  class="shrink-0"
                  data-test="container-dependent-count"
                >
                  {{ t('containerComponents.dependencyGraph.requiredByCount', { count: c.dependentCount }) }}
                </AppBadge>
                <AppBadge
                  v-if="adjacency.cycleMemberIds.has(c.id)"
                  tone="warning"
                  size="xs"
                  class="shrink-0"
                  data-test="container-cycle-badge"
                >
                  {{ t('containerComponents.dependencyGraph.cycle') }}
                </AppBadge>
                <AppBadge
                  v-if="adjacency.unresolvedTargetsByNodeId.has(c.id)"
                  tone="warning"
                  size="xs"
                  class="shrink-0"
                  data-test="container-unresolved-badge"
                >
                  {{
                    t('containerComponents.dependencyGraph.unresolved', {
                      targets: adjacency.unresolvedTargetsByNodeId.get(c.id)?.join(', '),
                    })
                  }}
                </AppBadge>
                <AppBadge
                  v-if="adjacency.ambiguousTargetsByNodeId.has(c.id)"
                  tone="warning"
                  size="xs"
                  class="shrink-0"
                  data-test="container-ambiguous-badge"
                >
                  {{
                    t('containerComponents.dependencyGraph.ambiguous', {
                      targets: adjacency.ambiguousTargetsByNodeId.get(c.id)?.join(', '),
                    })
                  }}
                </AppBadge>
              </div>
              <div class="text-2xs mt-0.5 truncate dd-text-muted">{{ c.image }}</div>
          </div>
          </template>
        </template>
        <!-- Version comparison -->
        <template #cell-version="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div>
          <div v-if="c.isDigestPinned && c.updateKind === 'digest' && c.newDigest && c.currentDigest" class="container-version-query">
            <div class="container-version-flow">
              <span class="container-version-current inline-flex items-center gap-1 min-w-0">
                <AppIcon
                  v-if="c.tagPinGated"
                  name="pin"
                  :size="12"
                  class="dd-text-muted shrink-0"
                  data-test="container-tag-pinned-glyph"
                  :aria-label="t('containerComponents.groupedViews.ariaPinnedTag')"
                  v-tooltip.top="tt(t('containerComponents.groupedViews.pinnedTagTooltip'))"
                />
                <span class="container-version-tag text-2xs-plus dd-text-secondary" v-tooltip.top="c.currentDigest">{{ formatShortDigest(c.currentDigest) }}</span>
              </span>
              <AppIcon name="arrow-right" :size="8" class="container-version-arrow dd-text-muted shrink-0" />
              <CopyableTag :tag="c.newDigest" class="container-version-tag container-version-tag-target text-2xs-plus font-semibold" style="color: var(--dd-primary-text);" @click.stop>{{ formatShortDigest(c.newDigest) }}</CopyableTag>
            </div>
          </div>
          <!-- #356 / #370 regression guard: non-digest-pinned containers (floating or
               specific tag with digest watch, e.g. `:latest`, `v8.13.2`) show the
               human-readable TAG ONLY here — the digest delta belongs in the tooltip.
               Do NOT render a visible `sha256:… → sha256:…` pair in this branch; that
               display is for the digest-PINNED branch directly above. This bug has
               regressed twice (#356 fixed it, b40d3db8 re-broke it → #370). -->
          <div v-else-if="c.updateKind === 'digest' && c.newDigest && c.currentDigest" class="container-version-query">
            <div class="container-version-flow">
              <template v-if="c.updateInsight">
                <span class="container-version-current inline-flex items-center gap-1 min-w-0">
                  <AppIcon
                    v-if="c.tagPinGated"
                    name="pin"
                    :size="12"
                    class="dd-text-muted shrink-0"
                    data-test="container-tag-pinned-glyph"
                    :aria-label="t('containerComponents.groupedViews.ariaPinnedTag')"
                    v-tooltip.top="tt(t('containerComponents.groupedViews.pinnedTagTooltip'))"
                  />
                  <CopyableTag
                    :tag="c.currentTag"
                    class="container-version-tag text-2xs-plus dd-text-secondary"
                    :idle-tooltip="tt(`${c.currentTag} — ${formatShortDigest(c.currentDigest)} → ${formatShortDigest(c.newDigest)}`)"
                    @click.stop
                  >{{ c.currentTag }}</CopyableTag>
                </span>
                <AppIcon name="arrow-right" :size="8" class="container-version-arrow dd-text-muted shrink-0" />
                <CopyableTag
                  :tag="c.updateInsight.tag"
                  class="container-version-tag container-version-tag-target text-2xs-plus font-semibold"
                  :style="{ color: updateInsightColor().text }"
                  :idle-tooltip="tt(updateInsightTooltip(c.updateInsight))"
                  @click.stop
                >{{ c.updateInsight.tag }}</CopyableTag>
                <NoUpdateReasonBadge v-if="c.noUpdateReason" :reason="c.noUpdateReason" />
              </template>
              <span v-else class="container-version-current inline-flex items-center gap-1 min-w-0">
                <AppIcon
                  v-if="c.tagPinGated"
                  name="pin"
                  :size="12"
                  class="dd-text-muted shrink-0"
                  data-test="container-tag-pinned-glyph"
                  :aria-label="t('containerComponents.groupedViews.ariaPinnedTag')"
                  v-tooltip.top="tt(t('containerComponents.groupedViews.pinnedTagTooltip'))"
                />
                <CopyableTag
                  :tag="c.currentTag"
                  class="container-version-tag container-version-tag-target text-2xs-plus font-semibold"
                  style="color: var(--dd-primary-text);"
                  :idle-tooltip="tt(`${c.currentTag} — ${formatShortDigest(c.currentDigest)} → ${formatShortDigest(c.newDigest)}`)"
                  @click.stop
                >{{ c.currentTag }}</CopyableTag>
              </span>
            </div>
          </div>
          <div v-else-if="c.newTag" class="container-version-query">
            <div class="container-version-flow">
              <span class="container-version-current inline-flex items-center gap-1 min-w-0">
                <AppIcon
                  v-if="c.tagPinGated"
                  name="pin"
                  :size="12"
                  class="dd-text-muted shrink-0"
                  data-test="container-tag-pinned-glyph"
                  :aria-label="t('containerComponents.groupedViews.ariaPinnedTag')"
                  v-tooltip.top="tt(t('containerComponents.groupedViews.pinnedTagTooltip'))"
                />
                <span class="container-version-tag text-2xs-plus dd-text-secondary" v-tooltip.top="c.currentTag">{{ c.currentTag }}</span>
              </span>
              <AppIcon name="arrow-right" :size="8" class="container-version-arrow dd-text-muted shrink-0" />
              <CopyableTag :tag="c.newTag" class="container-version-tag container-version-tag-target text-2xs-plus font-semibold" style="color: var(--dd-primary-text);" @click.stop>{{ c.newTag }}</CopyableTag>
              <BaseImageUpdateBadge v-if="c.baseImageUpdate" />
            </div>
          </div>
          <div v-else-if="c.updateInsight" class="container-version-query">
            <div class="container-version-flow">
              <span class="container-version-current inline-flex items-center gap-1 min-w-0">
                <AppIcon
                  v-if="c.tagPinGated"
                  name="pin"
                  :size="12"
                  class="dd-text-muted shrink-0"
                  data-test="container-tag-pinned-glyph"
                  :aria-label="t('containerComponents.groupedViews.ariaPinnedTag')"
                  v-tooltip.top="tt(t('containerComponents.groupedViews.pinnedTagTooltip'))"
                />
                <span class="container-version-tag text-2xs-plus dd-text-secondary" v-tooltip.top="c.currentTag">{{ c.currentTag }}</span>
              </span>
              <AppIcon name="arrow-right" :size="8" class="container-version-arrow dd-text-muted shrink-0" />
              <CopyableTag
                :tag="c.updateInsight.tag"
                class="container-version-tag container-version-tag-target text-2xs-plus font-semibold"
                :style="{ color: updateInsightColor().text }"
                :idle-tooltip="tt(updateInsightTooltip(c.updateInsight))"
                @click.stop
              >{{ c.updateInsight.tag }}</CopyableTag>
              <NoUpdateReasonBadge v-if="c.noUpdateReason" :reason="c.noUpdateReason" />
            </div>
          </div>
          <div v-else class="text-center">
            <!-- Registry errors are flagged in the registry column (warning glyph + tooltip);
                 the tag cell keeps showing the container's actual tag. -->
            <div class="inline-flex items-center justify-center gap-1">
              <AppIcon
                v-if="c.tagPinGated"
                name="pin"
                :size="12"
                class="dd-text-muted shrink-0"
                data-test="container-tag-pinned-glyph"
                :aria-label="t('containerComponents.groupedViews.ariaPinnedTag')"
                v-tooltip.top="tt(t('containerComponents.groupedViews.pinnedTagTooltip'))"
              />
              <span class="text-2xs-plus dd-text-secondary truncate max-w-[140px]" v-tooltip.top="c.currentTag">{{ c.currentTag }}</span>
              <NoUpdateReasonBadge v-if="c.noUpdateReason" :reason="c.noUpdateReason" />
            </div>
            <div v-if="getContainerListPolicyState(c).snoozed || getContainerListPolicyState(c).skipped || getContainerListPolicyState(c).maturityBlocked"
                 class="mt-1 inline-flex items-center justify-center gap-1">
              <span v-if="getContainerListPolicyState(c).snoozed"
                    class="inline-flex items-center justify-center"
                    style="color: var(--dd-info);"
                    :aria-label="t('containerComponents.groupedViews.ariaSnoozedUpdates')"
                    v-tooltip.top="tt(containerPolicyTooltip(c, 'snoozed'))">
                <AppIcon name="pause" :size="14" />
              </span>
              <span v-if="getContainerListPolicyState(c).skipped"
                    class="inline-flex items-center justify-center"
                    style="color: var(--dd-warning);"
                    :aria-label="t('containerComponents.groupedViews.ariaSkippedUpdates')"
                    v-tooltip.top="tt(containerPolicyTooltip(c, 'skipped'))">
                <AppIcon name="skip-forward" :size="14" />
              </span>
              <span v-if="getContainerListPolicyState(c).maturityBlocked"
                    class="inline-flex items-center justify-center"
                    style="color: var(--dd-primary);"
                    :aria-label="t('containerComponents.groupedViews.ariaMaturityBlocked')"
                    v-tooltip.top="tt(containerPolicyTooltip(c, 'maturity', nowMs))">
                <AppIcon name="clock" :size="14" />
              </span>
              <span v-if="getContainerListPolicyState(c).maturityBlocked && getMaturityCountdownLabel(c)"
                    class="text-2xs dd-text-muted"
                    data-test="maturity-countdown-label">{{ getMaturityCountdownLabel(c) }}</span>
            </div>
          </div>
          </div>
          </template>
        </template>
        <!-- Software version (OCI org.opencontainers.image.version or dd.inspect.tag.path value; falls back to image tag) -->
        <template #cell-softwareVersion="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div class="text-center">
            <span class="text-2xs-plus dd-text-secondary truncate max-w-[140px]"
                  v-tooltip.top="c.softwareVersion ?? c.currentTag"
                  data-test="container-software-version-col">
              {{ c.softwareVersion ?? c.currentTag }}
            </span>
          </div>
          </template>
        </template>
        <!-- Update state -->
        <template #cell-kind="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div
            data-test="container-update-state"
            class="flex min-w-0 flex-col items-center justify-center gap-0.5 text-2xs-plus"
          >
            <span
              class="inline-flex min-w-0 items-center gap-1.5 font-semibold"
              :style="{ color: getContainerUpdateStateColor(c) }"
              v-tooltip.top="tt(getContainerUpdateStateTooltip(c))"
            >
              <span class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: toneFillColor(getContainerUpdateStateColor(c)) }"></span>
              <span class="truncate">{{ getContainerUpdateStateLabel(c) }}</span>
            </span>
            <span
              v-if="getDigestDelta(c)"
              data-test="container-update-digest-delta"
              class="inline-flex min-w-0 items-center gap-1 font-mono text-2xs dd-text-secondary"
              v-tooltip.top="tt(`${getDigestDelta(c)!.fromFull} → ${getDigestDelta(c)!.toFull}`)"
            >
              <span class="truncate">{{ getDigestDelta(c)!.from }}</span>
              <AppIcon name="arrow-right" :size="8" class="dd-text-muted shrink-0" />
              <span class="truncate">{{ getDigestDelta(c)!.to }}</span>
            </span>
            <span
              v-if="c.newTag && c.bouncer === 'blocked'"
              class="inline-flex items-center gap-1 text-2xs dd-text-danger"
              v-tooltip.top="tt(blockedUpdateTooltip(c))"
            >
              <AppIcon name="lock" :size="11" />
              {{ t('containerComponents.groupedViews.blockedByBouncer') }}
            </span>
            <SuggestedTagBadge :tag="c.suggestedTag" :current-tag="c.currentTag" />
          </div>
          </template>
        </template>
        <!-- Status -->
        <template #cell-status="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div class="flex items-center justify-center">
            <span
              data-test="container-runtime-status"
              class="inline-flex items-center gap-1.5 text-2xs-plus font-medium"
              :style="{ color: getContainerStatusColor(c) }"
              v-tooltip.top="tt(getContainerStatusLabel(c))"
            >
              <AppIcon
                v-if="isContainerUpdating(c) || isContainerScanning(c) || isContainerQueued(c)"
                :name="getContainerStatusIcon(c)"
                :size="12"
                :class="isContainerUpdating(c) || isContainerScanning(c) ? 'dd-spin' : ''"
              />
              <span v-else class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: toneFillColor(getContainerStatusColor(c)) }"></span>
              <span class="dd-cell-show-80">{{ getContainerStatusLabel(c) }}</span>
            </span>
          </div>
          </template>
        </template>
        <!-- Bouncer column removed — blocked state integrated into update button -->
        <!-- Server -->
        <template #cell-server="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <span
            data-test="container-server-text"
            class="block max-w-[140px] truncate text-2xs-plus dd-text-secondary"
            v-tooltip.top="tt(c.server)"
          >
            {{ parseServer(c.server).name }}
          </span>
          </template>
        </template>
        <!-- Registry -->
        <template #cell-registry="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div class="inline-flex items-center justify-center gap-1.5">
            <span
              data-test="container-registry-text"
              class="block max-w-[140px] truncate text-2xs-plus dd-text-secondary"
              v-tooltip.top="tt(registryLabel(c.registry, c.registryUrl, c.registryName))"
            >
              {{ registryLabel(c.registry, c.registryUrl, c.registryName) }}
            </span>
            <span v-if="hasRegistryError(c)"
                  class="inline-flex items-center justify-center"
                  style="color: var(--dd-danger);"
                  :aria-label="t('containerComponents.groupedViews.ariaRegistryError')"
                  v-tooltip.top="tt(registryErrorTooltip(c))">
              <AppIcon name="warning" :size="12" />
            </span>
          </div>
          </template>
        </template>
        <!-- When the Resources column is visible, links stay separate from lifecycle actions
             in a stable Source → Release notes → Registry order. If the user hides the column,
             the same component is rendered in More below (#498). -->
        <template #cell-links="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div class="flex items-center justify-center">
            <ContainerLinkActions
              :source-repo="c.sourceRepo"
              :release-notes="c.releaseNotes"
              :current-release-notes="c.currentReleaseNotes"
              :release-link="c.releaseLink"
              :links="c.links"
              :container-id="c.id"
              :from-tag="c.currentTag"
              :to-tag="c.newTag"
              :registry="c.registry"
              :registry-name="c.registryName"
              :registry-url="c.registryUrl"
              icon-size="sm"
            />
          </div>
          </template>
        </template>
        <!-- Uptime -->
        <template #cell-uptime="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <span class="text-2xs-plus dd-text-secondary font-mono" v-tooltip.top="tt(c.details?.startedAt ?? '')">
            {{ formatUptimeFromIso(c.details?.startedAt, nowMs, locale, t) }}
          </span>
          </template>
        </template>
        <!-- Ports -->
        <template #cell-ports="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <div v-if="(c.details?.ports?.length ?? 0) > 0" class="flex items-center gap-1.5 flex-wrap text-2xs-plus font-mono">
            <ContainerPortEntry
              v-for="entry in getEnrichedPorts(c).slice(0, 2)"
              :key="entry.raw"
              :href="entry.href"
              :label="entry.label"
            />
            <span
              v-if="getEnrichedPorts(c).length > 2"
              class="text-3xs dd-text-muted"
              v-tooltip.top="tt(getEnrichedPorts(c).slice(2).map((p) => p.label).join(', '))"
            >+{{ getEnrichedPorts(c).length - 2 }}</span>
          </div>
          <span v-else class="text-2xs-plus dd-text-muted">—</span>
          </template>
        </template>
        <!-- Actions -->
        <template #actions="{ row: c }">
          <template v-if="isContainerTableRow(c)">
          <template v-if="!containerActionsEnabled">
            <div class="flex items-center justify-end gap-2">
              <span class="text-2xs dd-text-muted">{{ t('containerComponents.groupedViews.actionsDisabled') }}</span>
              <AppIconButton icon="lock" size="sm" variant="muted"
                class="cursor-not-allowed opacity-60"
                :disabled="true"
                :tooltip="tt(containerActionsDisabledReason)"
                @click.stop />
            </div>
          </template>
          <!-- Icon-style actions (compact). In table mode each AppIconButton is `toolbar`
               size (w-8=32px) so all icons share the same fixed width and
               justify-end pins them to consistent X positions across rows,
               while still fitting the 180px actions column. Card mode never reaches this slot:
               the #card template below owns its own action row at the 44px `sm` target size. -->
          <template v-else-if="tableActionStyle === 'icons'">
            <div class="flex items-center justify-end gap-0.5">
              <AppIconButton v-if="updateBtnState(c) === 'hard'" icon="lock" size="toolbar" variant="muted"
                      class="cursor-not-allowed opacity-50"
                      :disabled="true"
                      :tooltip="tt(updateBtnTooltip(c))" @click.stop />
              <AppIconButton v-else-if="updateBtnState(c) === 'soft'" icon="cloud-download" size="toolbar" variant="warning"
                      class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                      :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-bg-hover hover:scale-110 active:scale-95'"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(updateBtnTooltip(c))" @click.stop="confirmUpdate(c)" />
              <AppIconButton v-else-if="updateBtnState(c) === 'ready'" icon="cloud-download" size="toolbar" variant="muted"
                      class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                      :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text-success hover:dd-bg-hover hover:scale-110 active:scale-95'"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(updateBtnTooltip(c))" @click.stop="confirmUpdate(c)" />
              <AppIconButton v-else-if="c.status === 'running'" icon="stop" size="toolbar" variant="muted"
                      class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                      :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text-danger hover:dd-bg-hover hover:scale-110 active:scale-95'"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(t('containerComponents.groupedViews.stopAction'))" @click.stop="confirmStop(c)" />
              <AppIconButton v-else icon="play" size="toolbar" variant="muted"
                      class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                      :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text-success hover:dd-bg-hover hover:scale-110 active:scale-95'"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(t('containerComponents.groupedViews.startAction'))" @click.stop="startContainer(c)" />
              <AppIconButton v-if="canCancelUpdate(c)" icon="x" size="toolbar" variant="danger"
                      class="transition-[color,background-color,border-color,opacity,transform,box-shadow] hover:dd-bg-hover hover:scale-110 active:scale-95"
                      :tooltip="tt(t('containerComponents.groupedViews.cancelUpdateTooltip'))" @click.stop="cancelUpdate(c)" />
              <AppIconButton icon="more" size="toolbar" variant="muted"
                      class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                      :class="[
                        isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text hover:dd-bg-hover hover:scale-110 active:scale-95',
                        openActionsMenu === c.id && !isRowLocked(c) ? 'dd-bg-elevated dd-text' : '',
                      ]"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(t('containerComponents.groupedViews.moreButton'))" @click.stop="toggleActionsMenu(c.id, $event)" />
            </div>
          </template>
          <!-- Button-style actions (full) -->
          <template v-else>
            <div class="flex items-center justify-end gap-1">
              <AppButton
                      v-if="canCancelUpdate(c)"
                      size="md"
                      variant="danger"
                      weight="bold"
                      class="inline-flex items-center justify-center whitespace-nowrap"
                      @click.stop="cancelUpdate(c)">
                <AppIcon name="x" :size="12" class="mr-1" /> {{ t('containerComponents.groupedViews.cancelButton') }}
              </AppButton>
            <div v-if="hasRawUpdateCandidate(c) && updateBtnState(c) !== 'none'" class="inline-flex items-center gap-1">
              <!-- Blocked: muted split button (any hard eligibility blocker) -->
              <AppSplitButton v-if="updateBtnState(c) === 'hard'"
                   variant="muted" class="min-w-[110px]" primary-class="flex-1"
                   primary-disabled
                   :menu-open="openActionsMenu === c.id"
                   :menu-label="t('containerComponents.groupedViews.openActionsMenu')"
                   v-tooltip.top="tt(updateBtnTooltip(c))"
                   @menu="toggleActionsMenu(c.id, $event)">
                <AppIcon name="lock" :size="14" class="mr-1" /> {{ t('containerComponents.groupedViews.blockedButton') }}
              </AppSplitButton>
              <!-- Soft-blocked: amber split button (manual update still works, warn-and-confirm on click) -->
              <AppSplitButton v-else-if="updateBtnState(c) === 'soft'" variant="warning"
                   :class="isRowLocked(c) ? 'opacity-50' : ''"
                   :primary-disabled="isRowLocked(c)" :menu-disabled="isRowLocked(c)"
                   :menu-open="openActionsMenu === c.id"
                   :menu-label="t('containerComponents.groupedViews.openUpdateActionsMenu')"
                   v-tooltip.top="tt(updateBtnTooltip(c))"
                   @primary="confirmUpdate(c)" @menu="toggleActionsMenu(c.id, $event)">
                <AppIcon name="cloud-download" :size="14" class="mr-1" /> {{ t('containerComponents.groupedViews.updateButton') }}
              </AppSplitButton>
              <!-- Ready: green split button -->
              <AppSplitButton v-else variant="success"
                   :class="isRowLocked(c) ? 'opacity-50' : ''"
                   :primary-disabled="isRowLocked(c)" :menu-disabled="isRowLocked(c)"
                   :menu-open="openActionsMenu === c.id"
                   :menu-label="t('containerComponents.groupedViews.openUpdateActionsMenu')"
                   @primary="confirmUpdate(c)" @menu="toggleActionsMenu(c.id, $event)">
                <AppIcon name="cloud-download" :size="14" class="mr-1" /> {{ t('containerComponents.groupedViews.updateButton') }}
              </AppSplitButton>
            </div>
            <div v-else class="flex items-center justify-end gap-1">
              <AppIconButton v-if="c.status === 'running'"
                      icon="stop" size="toolbar" variant="danger"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(t('containerComponents.groupedViews.stopAction'))" @click.stop="confirmStop(c)" />
              <AppIconButton v-else
                      icon="play" size="toolbar" variant="success"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(t('containerComponents.groupedViews.startAction'))" @click.stop="startContainer(c)" />
              <AppIconButton icon="restart" size="toolbar" variant="muted"
                      :disabled="isRowLocked(c)"
                      :tooltip="tt(t('containerComponents.groupedViews.restartAction'))" @click.stop="confirmRestart(c)" />
            </div>
            </div>
          </template>
          </template>
        </template>

        <!-- Card view -->
        <template #card="{ row: c, selected }">
          <template v-if="isContainerTableRow(c)">
          <!-- `selected` (the outer DataTable wrapper already draws the selection border/ring
               via its own scoped `.dd-data-table-card-selected` class) is intentionally unused
               here — this slot's content only owns the interior, never the card's own chrome. -->
          <div
            class="relative flex flex-col flex-1 transition-opacity"
            :class="{ 'opacity-30': isRowLocked(c) }"
          >
          <!-- Card header -->
          <div class="px-4 pt-4 pb-2 flex items-start justify-between">
            <div class="flex items-center gap-3 min-w-0">
              <label
                v-if="containerActionsEnabled"
                class="flex size-11 shrink-0 items-center justify-center -ms-4 -me-3 cursor-pointer"
                @click.stop
              >
                <input
                  type="checkbox"
                  :checked="isSelected(c.id)"
                  :aria-label="t('containerComponents.selection.selectRow', { name: c.name })"
                  data-test="container-select"
                  class="shrink-0 accent-[var(--dd-secondary)]"
                  @click.stop="toggle(c.id)"
                  @keydown.enter.stop
                  @keydown.space.stop
                />
              </label>
              <ContainerIcon :icon="c.icon" :size="44" class="shrink-0" />
              <div class="min-w-0">
                <div class="text-sm-plus font-semibold truncate dd-text">
                  {{ c.name }}
                </div>
                <div class="text-2xs-plus truncate mt-0.5 dd-text-muted">
                  {{ c.image }}:{{ c.currentTag }} <span class="dd-text-secondary">&middot;</span>
                  <span data-test="container-card-server-text">{{ parseServer(c.server).name }}</span><template v-if="parseServer(c.server).env"> <span class="dd-text-secondary">({{ parseServer(c.server).env }})</span></template>
                  <span class="dd-text-secondary">&middot;</span>
                  <span data-test="container-card-registry-text">{{ registryLabel(c.registry, c.registryUrl, c.registryName) }}</span>
                </div>
              </div>
            </div>
            <!-- Update-state badge (the card's primary at-a-glance signal) + policy-state icons.
                 Registry moved down to the subtitle line — it's secondary metadata, not the
                 headline. The badge is suppressed on a registry error so the red error icon
                 below isn't contradicted by a green "Current". -->
            <div class="flex items-center gap-1.5 shrink-0 ml-2">
              <span
                v-if="!hasRegistryError(c)"
                data-test="container-card-update-state"
                class="inline-flex items-center gap-1.5 shrink-0 text-2xs-plus font-semibold"
                :style="{ color: getContainerUpdateStateColor(c) }"
                v-tooltip.top="tt(getContainerUpdateStateTooltip(c))"
              >
                <span class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: toneFillColor(getContainerUpdateStateColor(c)) }"></span>
                {{ getContainerUpdateStateLabel(c) }}
              </span>
              <span v-if="hasRegistryError(c)"
                    class="inline-flex items-center justify-center"
                    style="color: var(--dd-danger);"
                    :aria-label="t('containerComponents.groupedViews.ariaRegistryError')"
                    v-tooltip.top="tt(registryErrorTooltip(c))">
                <AppIcon name="warning" :size="12" />
              </span>
              <span v-if="getContainerListPolicyState(c).snoozed"
                    class="inline-flex items-center justify-center"
                    style="color: var(--dd-info);"
                    :aria-label="t('containerComponents.groupedViews.ariaSnoozedUpdates')"
                    v-tooltip.top="tt(containerPolicyTooltip(c, 'snoozed'))">
                <AppIcon name="pause" :size="12" />
              </span>
              <span v-if="getContainerListPolicyState(c).skipped"
                    class="inline-flex items-center justify-center"
                    style="color: var(--dd-warning);"
                    :aria-label="t('containerComponents.groupedViews.ariaSkippedUpdates')"
                    v-tooltip.top="tt(containerPolicyTooltip(c, 'skipped'))">
                <AppIcon name="skip-forward" :size="12" />
              </span>
              <span v-if="getContainerListPolicyState(c).maturityBlocked"
                    class="inline-flex items-center justify-center"
                    style="color: var(--dd-primary);"
                    :aria-label="t('containerComponents.groupedViews.ariaMaturityBlocked')"
                    v-tooltip.top="tt(containerPolicyTooltip(c, 'maturity', nowMs))">
                <AppIcon name="clock" :size="12" />
              </span>
              <span v-if="getContainerListPolicyState(c).maturityBlocked && getMaturityCountdownLabel(c)"
                    class="text-2xs dd-text-muted"
                    data-test="maturity-countdown-label">{{ getMaturityCountdownLabel(c) }}</span>
            </div>
          </div>

          <!-- Card body -- inline Current / Latest. Structured per branch (rather than one
               shared "Current" tag reused across branches) so the #356/#370 guard branch can
               match the table's #cell-version cell EXACTLY: non-digest-pinned containers show
               the tag ONLY, with the digest delta folded into the tag's own :idle-tooltip —
               never a visible sha256 pair. Do NOT collapse this back into a single shared
               "Current" tag with a tooltip on the state badge; that regressed twice (#356, #370). -->
          <div class="px-4 py-3 min-w-0">
            <div class="flex items-center gap-2 flex-wrap min-w-0">
              <AppIcon
                v-if="c.tagPinGated"
                name="pin"
                :size="12"
                class="dd-text-muted shrink-0"
                data-test="container-tag-pinned-glyph"
                :aria-label="t('containerComponents.groupedViews.ariaPinnedTag')"
                v-tooltip.top="tt(t('containerComponents.groupedViews.pinnedTagTooltip'))"
              />
              <template v-if="c.isDigestPinned && c.updateKind === 'digest' && c.newDigest && c.currentDigest">
                <CopyableTag :tag="c.currentDigest" class="text-xs font-bold dd-text truncate max-w-[120px]" @click.stop>
                  {{ formatShortDigest(c.currentDigest) }}
                </CopyableTag>
                <span class="text-2xs-plus mx-0.5 dd-text-muted shrink-0" aria-hidden="true">&rarr;</span>
                <CopyableTag :tag="c.newDigest" class="text-xs font-bold truncate max-w-[140px]"
                      :style="{ color: updateKindColor(c.updateKind).text }" @click.stop>
                  {{ formatShortDigest(c.newDigest) }}
                </CopyableTag>
              </template>
              <!-- #356 / #370 regression guard — mirrors the table's #cell-version guard branch
                   exactly: TAG ONLY, digest delta in the CopyableTag's :idle-tooltip. -->
              <template v-else-if="c.updateKind === 'digest' && c.newDigest && c.currentDigest">
                <template v-if="c.updateInsight">
                  <CopyableTag
                    :tag="c.currentTag"
                    class="text-xs font-bold dd-text truncate max-w-[120px]"
                    :idle-tooltip="tt(`${c.currentTag} — ${formatShortDigest(c.currentDigest)} → ${formatShortDigest(c.newDigest)}`)"
                    @click.stop
                  >{{ c.currentTag }}</CopyableTag>
                  <span class="text-2xs-plus mx-0.5 dd-text-muted shrink-0" aria-hidden="true">&rarr;</span>
                  <CopyableTag
                    :tag="c.updateInsight.tag"
                    class="text-xs font-bold truncate max-w-[140px]"
                    :style="{ color: updateInsightColor().text }"
                    :idle-tooltip="tt(updateInsightTooltip(c.updateInsight))"
                    @click.stop
                  >{{ c.updateInsight.tag }}</CopyableTag>
                  <NoUpdateReasonBadge v-if="c.noUpdateReason" :reason="c.noUpdateReason" class="ml-1" />
                </template>
                <CopyableTag
                  v-else
                  :tag="c.currentTag"
                  class="text-xs font-bold truncate max-w-[140px]"
                  :style="{ color: updateKindColor(c.updateKind).text }"
                  :idle-tooltip="tt(`${c.currentTag} — ${formatShortDigest(c.currentDigest)} → ${formatShortDigest(c.newDigest)}`)"
                  @click.stop
                >{{ c.currentTag }}</CopyableTag>
              </template>
              <template v-else-if="c.newTag">
                <CopyableTag :tag="c.currentTag" class="text-xs font-bold dd-text truncate max-w-[120px]" @click.stop>
                  {{ c.currentTag }}
                </CopyableTag>
                <span class="text-2xs-plus mx-0.5 dd-text-muted shrink-0" aria-hidden="true">&rarr;</span>
                <CopyableTag :tag="c.newTag" class="text-xs font-bold truncate max-w-[140px]"
                      :style="{ color: updateKindColor(c.updateKind).text }" @click.stop>
                  {{ c.newTag }}
                </CopyableTag>
                <BaseImageUpdateBadge v-if="c.baseImageUpdate" class="ml-1" />
              </template>
              <template v-else-if="c.updateInsight">
                <CopyableTag :tag="c.currentTag" class="text-xs font-bold dd-text truncate max-w-[120px]" @click.stop>
                  {{ c.currentTag }}
                </CopyableTag>
                <span class="text-2xs-plus mx-0.5 dd-text-muted shrink-0" aria-hidden="true">&rarr;</span>
                <CopyableTag
                  :tag="c.updateInsight.tag"
                  class="text-xs font-bold truncate max-w-[140px]"
                  :style="{ color: updateInsightColor().text }"
                  :idle-tooltip="tt(updateInsightTooltip(c.updateInsight))"
                  @click.stop
                >
                  {{ c.updateInsight.tag }}
                </CopyableTag>
                <NoUpdateReasonBadge v-if="c.noUpdateReason" :reason="c.noUpdateReason" class="ml-1" />
              </template>
              <template v-else>
                <CopyableTag :tag="c.currentTag" class="text-xs font-bold dd-text truncate max-w-[120px]" @click.stop>
                  {{ c.currentTag }}
                </CopyableTag>
                <!-- Registry errors surface via the card's warning glyph, not a tag-line pill. -->
                <NoUpdateReasonBadge v-if="c.noUpdateReason" :reason="c.noUpdateReason" class="ml-1" />
              </template>
            </div>
            <div
              v-if="getDigestDelta(c)"
              data-test="container-update-digest-delta"
              class="mt-1.5 flex min-w-0 items-center gap-1 font-mono text-2xs-plus dd-text-secondary"
              v-tooltip.top="tt(`${getDigestDelta(c)!.fromFull} → ${getDigestDelta(c)!.toFull}`)"
            >
              <span class="truncate">{{ getDigestDelta(c)!.from }}</span>
              <AppIcon name="arrow-right" :size="8" class="dd-text-muted shrink-0" />
              <span class="truncate">{{ getDigestDelta(c)!.to }}</span>
            </div>
            <!-- Resource links live in the footer's shared icon group. Keeping release notes in
                 popover mode prevents the intermediate-release tree from inflating card height. -->
            <div v-if="c.suggestedTag" class="flex items-center gap-2 flex-wrap mt-2">
              <SuggestedTagBadge :tag="c.suggestedTag" :current-tag="c.currentTag" />
            </div>
            <div v-if="(c.details?.ports?.length ?? 0) > 0" class="flex items-center gap-1.5 flex-wrap mt-2 text-2xs-plus font-mono">
              <AppIcon name="network" :size="10" class="dd-text-muted shrink-0" />
              <ContainerPortEntry
                v-for="entry in getEnrichedPorts(c).slice(0, 3)"
                :key="entry.raw"
                :href="entry.href"
                :label="entry.label"
              />
              <span
                v-if="getEnrichedPorts(c).length > 3"
                class="text-3xs dd-text-muted"
                v-tooltip.top="tt(getEnrichedPorts(c).slice(3).map((p) => p.label).join(', '))"
              >+{{ getEnrichedPorts(c).length - 3 }}</span>
            </div>
          </div>

          <div
            class="px-4 pt-2.5 flex flex-wrap w-full justify-end mt-auto"
            :style="{ backgroundColor: 'var(--dd-bg-elevated)' }"
            data-test="container-card-resource-actions"
          >
            <ContainerLinkActions
              :source-repo="c.sourceRepo"
              :release-notes="c.releaseNotes"
              :current-release-notes="c.currentReleaseNotes"
              :release-link="c.releaseLink"
              :links="c.links"
              :container-id="c.id"
              :from-tag="c.currentTag"
              :to-tag="c.newTag"
              :registry="c.registry"
              :registry-name="c.registryName"
              :registry-url="c.registryUrl"
              icon-size="sm"
            />
          </div>

          <!-- Card footer -->
          <div class="px-4 pb-2.5 pt-1 flex flex-wrap items-center justify-between gap-2"
               :style="{
                 backgroundColor: 'var(--dd-bg-elevated)',
               }">
            <span
              data-test="container-card-runtime-status"
              class="inline-flex items-center gap-1.5 text-2xs-plus font-semibold"
              :style="{ color: getContainerStatusColor(c) }"
              v-tooltip.top="tt(getContainerStatusLabel(c))"
            >
              <AppIcon
                v-if="isContainerUpdating(c) || isContainerScanning(c) || isContainerQueued(c)"
                :name="getContainerStatusIcon(c)"
                :size="12"
                :class="isContainerUpdating(c) || isContainerScanning(c) ? 'dd-spin' : ''"
              />
              <span v-else class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: toneFillColor(getContainerStatusColor(c)) }"></span>
              {{ getContainerStatusLabel(c) }}
            </span>
            <span
              v-if="c.status === 'running' && c.details?.startedAt"
              class="text-2xs-plus dd-text-muted font-mono"
              data-test="container-card-uptime"
              v-tooltip.top="tt(c.details.startedAt)"
            >{{ formatUptimeFromIso(c.details.startedAt, nowMs, locale, t) }}</span>

            <!-- Card actions: the same icon-style action row as the table's #actions slot
                 above (same buttons/handlers/conditions — stop/start/restart/scan/update/
                 more-kebab, recheck reachable via the kebab's toggleActionsMenu), reused here
                 rather than a separate hand-rolled footer button set. DataTable's own #card
                 slot fully replaces its generic composition (which is where #actions would
                 otherwise be invoked in card mode), so this row is written out again with
                 sizes fixed at the card's `sm` (44px) touch target instead of table's
                 `toolbar` (32px). -->
            <div class="flex items-center gap-1.5">
              <template v-if="!containerActionsEnabled">
                <span class="text-2xs dd-text-muted">{{ t('containerComponents.groupedViews.actionsDisabled') }}</span>
                <AppIconButton icon="lock" size="sm" variant="muted"
                  class="cursor-not-allowed opacity-60"
                  :disabled="true"
                  :tooltip="tt(containerActionsDisabledReason)"
                  @click.stop />
              </template>
              <template v-else>
                <AppIconButton v-if="updateBtnState(c) === 'hard'" icon="lock" size="sm" variant="muted"
                        class="cursor-not-allowed opacity-50"
                        :disabled="true"
                        :tooltip="tt(updateBtnTooltip(c))" @click.stop />
                <AppIconButton v-else-if="updateBtnState(c) === 'soft'" icon="cloud-download" size="sm" variant="warning"
                        class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                        :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-bg-hover hover:scale-110 active:scale-95'"
                        :disabled="isRowLocked(c)"
                        :tooltip="tt(updateBtnTooltip(c))" @click.stop="confirmUpdate(c)" />
                <AppIconButton v-else-if="updateBtnState(c) === 'ready'" icon="cloud-download" size="sm" variant="muted"
                        class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                        :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text-success hover:dd-bg-hover hover:scale-110 active:scale-95'"
                        :disabled="isRowLocked(c)"
                        :tooltip="tt(updateBtnTooltip(c))" @click.stop="confirmUpdate(c)" />
                <AppIconButton v-else-if="c.status === 'running'" icon="stop" size="sm" variant="muted"
                        class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                        :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text-danger hover:dd-bg-hover hover:scale-110 active:scale-95'"
                        :disabled="isRowLocked(c)"
                        :tooltip="tt(t('containerComponents.groupedViews.stopAction'))" @click.stop="confirmStop(c)" />
                <AppIconButton v-else icon="play" size="sm" variant="muted"
                        class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                        :class="isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text-success hover:dd-bg-hover hover:scale-110 active:scale-95'"
                        :disabled="isRowLocked(c)"
                        :tooltip="tt(t('containerComponents.groupedViews.startAction'))" @click.stop="startContainer(c)" />
                <AppIconButton v-if="canCancelUpdate(c)" icon="x" size="sm" variant="danger"
                        class="transition-[color,background-color,border-color,opacity,transform,box-shadow] hover:dd-bg-hover hover:scale-110 active:scale-95"
                        :tooltip="tt(t('containerComponents.groupedViews.cancelUpdateTooltip'))" @click.stop="cancelUpdate(c)" />
                <AppIconButton icon="more" size="sm" variant="muted"
                        class="transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                        :class="[
                          isRowLocked(c) ? 'opacity-50 cursor-not-allowed' : 'hover:dd-text hover:dd-bg-hover hover:scale-110 active:scale-95',
                          openActionsMenu === c.id && !isRowLocked(c) ? 'dd-bg-elevated dd-text' : '',
                        ]"
                        :disabled="isRowLocked(c)"
                        :tooltip="tt(t('containerComponents.groupedViews.moreButton'))" @click.stop="toggleActionsMenu(c.id, $event)" />
              </template>
            </div>
          </div>

          <!-- In-progress overlay -->
          <div
            v-if="isContainerScanning(c) || isContainerUpdating(c) || isContainerQueued(c)"
            class="absolute inset-0 flex items-center justify-center pointer-events-none z-10"
          >
            <div
              class="flex items-center gap-2 px-4 py-2 dd-rounded text-sm font-bold uppercase tracking-wider shadow-lg"
              :style="{
                backgroundColor: 'var(--dd-bg-elevated)',
                border: '1px solid var(--dd-border)',
                color: 'var(--dd-text)',
              }"
            >
              <AppIcon
                :name="isContainerQueued(c) && !isContainerUpdating(c) && !isContainerScanning(c) ? 'clock' : 'spinner'"
                :size="18"
                :class="isContainerQueued(c) && !isContainerUpdating(c) && !isContainerScanning(c) ? '' : 'dd-spin'"
              />
              <span>{{ isContainerQueued(c) && !isContainerUpdating(c) && !isContainerScanning(c) ? t('containerComponents.groupedViews.statusQueued') : isContainerScanning(c) && !isContainerUpdating(c) ? t('containerComponents.groupedViews.statusScanning') : getInProgressBadgeLabel(c) }}</span>
            </div>
          </div>
          </div>
          </template>
        </template>
      </DataTable>

    </template><!-- /filteredContainers.length > 0 -->

      <!-- Actions dropdown (teleported to body so it renders in all view modes) -->
      <Teleport to="body">
        <div v-if="containerActionsEnabled && openActionsContainer"
             class="z-modal min-w-[160px] py-1 dd-rounded shadow-lg"
             :style="{
               ...actionsMenuStyle,
               backgroundColor: 'var(--dd-bg-card)',
               border: '1px solid var(--dd-border-strong)',
               boxShadow: 'var(--dd-shadow-tooltip)',
             }"
             @click.stop>
          <div
            v-if="resourcesHidden && openActionsContainerHasResources"
            class="px-3 pb-2 pt-1"
            data-test="actions-menu-resource-actions"
          >
            <div class="mb-1 text-2xs-plus font-semibold dd-text-muted">
              {{ t('containersView.columns.resources') }}
            </div>
            <ContainerLinkActions
              :source-repo="openActionsContainer.sourceRepo"
              :release-notes="openActionsContainer.releaseNotes"
              :current-release-notes="openActionsContainer.currentReleaseNotes"
              :release-link="openActionsContainer.releaseLink"
              :links="openActionsContainer.links"
              :container-id="openActionsContainer.id"
              :from-tag="openActionsContainer.currentTag"
              :to-tag="openActionsContainer.newTag"
              :registry="openActionsContainer.registry"
              :registry-name="openActionsContainer.registryName"
              :registry-url="openActionsContainer.registryUrl"
              icon-size="sm"
            />
          </div>
          <div
            v-if="resourcesHidden && openActionsContainerHasResources"
            class="my-1"
            :style="{ borderTop: '1px solid var(--dd-border)' }"
          />
          <AppButton v-can="'containers:control'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" v-if="openActionsContainer.status === 'running'"
                  @click="confirmStop(openActionsContainer); closeActionsMenu()">
            <AppIcon name="stop" :size="12" class="w-3 text-center inline-flex justify-center" :style="{ color: 'var(--dd-danger)' }" />
            {{ t('containerComponents.groupedViews.stopAction') }}
          </AppButton>
          <AppButton v-can="'containers:control'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" v-else
                  @click="startContainer(openActionsContainer); closeActionsMenu()">
            <AppIcon name="play" :size="12" class="w-3 text-center inline-flex justify-center" :style="{ color: 'var(--dd-success)' }" />
            {{ t('containerComponents.groupedViews.startAction') }}
          </AppButton>
          <AppButton v-can="'containers:control'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" @click="confirmRestart(openActionsContainer); closeActionsMenu()">
            <AppIcon name="restart" :size="12" class="w-3 text-center inline-flex justify-center dd-text-muted" />
            {{ t('containerComponents.groupedViews.restartAction') }}
          </AppButton>
          <AppButton v-can="'containers:watch'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" @click="scanContainer(openActionsContainer); closeActionsMenu()">
            <AppIcon name="security" :size="12" class="w-3 text-center inline-flex justify-center" :style="{ color: 'var(--dd-secondary)' }" />
            {{ t('containerComponents.groupedViews.scanAction') }}
          </AppButton>
          <AppButton v-can="'containers:watch'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" @click="recheckContainer(openActionsContainer); closeActionsMenu()">
            <AppIcon name="restart" :size="12" class="w-3 text-center inline-flex justify-center dd-text-muted" />
            {{ t('containerComponents.groupedViews.recheckAction') }}
          </AppButton>
          <!-- Force update for blocked containers (even without newTag) -->
          <template v-if="updateMode !== 'notify' && openActionsContainer.bouncer === 'blocked' && !openActionsContainer.newTag">
            <div class="my-1" :style="{ borderTop: '1px solid var(--dd-border)' }" />
            <AppButton v-can="'containers:update'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" @click="confirmForceUpdate(openActionsContainer); closeActionsMenu()">
              <AppIcon name="bolt" :size="12" class="w-3 text-center inline-flex justify-center" :style="{ color: 'var(--dd-warning)' }" />
              {{ t('containerComponents.groupedViews.forceUpdateAction') }}
            </AppButton>
          </template>
          <template v-if="hasRawUpdateCandidate(openActionsContainer) && updateBtnState(openActionsContainer) !== 'none'">
            <div class="my-1" :style="{ borderTop: '1px solid var(--dd-border)' }" />
            <AppButton
                    v-if="isUpdateHardBlocked(openActionsContainer)"
                    size="md" variant="plain" weight="medium"
                    class="w-full text-left flex items-center gap-2 dd-text opacity-60 cursor-not-allowed"
                    :disabled="true"
                    v-tooltip.top="tt(getUpdateHardBlockerMessage(openActionsContainer))">
              <AppIcon name="lock" :size="12" class="w-3 text-center inline-flex justify-center" :style="{ color: 'var(--dd-danger)' }" />
              {{ t('containerComponents.fullPageDetail.blockedButton') }}
            </AppButton>
            <AppButton v-can="'containers:update'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" v-else-if="openActionsContainer.bouncer === 'blocked'"
                    @click="confirmForceUpdate(openActionsContainer); closeActionsMenu()">
              <AppIcon name="bolt" :size="12" class="w-3 text-center inline-flex justify-center" :style="{ color: 'var(--dd-warning)' }" />
              {{ t('containerComponents.groupedViews.forceUpdateAction') }}
            </AppButton>
            <AppButton v-can="'containers:update'" v-else size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text"
                    @click="confirmUpdate(openActionsContainer); closeActionsMenu()">
              <AppIcon name="cloud-download" :size="12" class="w-3 text-center inline-flex justify-center" :style="{ color: 'var(--dd-success)' }" />
              {{ t('containerComponents.groupedViews.updateAction') }}
            </AppButton>
            <AppButton v-can="'containers:update'" size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text" @click="skipUpdate(openActionsContainer); closeActionsMenu()">
              <AppIcon name="skip-forward" :size="12" class="w-3 text-center inline-flex justify-center dd-text-muted" />
              {{ t('containerComponents.groupedViews.skipUpdateAction') }}
            </AppButton>
          </template>
          <div class="my-1" :style="{ borderTop: '1px solid var(--dd-border)' }" />
          <AppButton size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text"
                  @click="openContainerGroupDialog(openActionsContainer); closeActionsMenu()">
            <AppIcon name="stack" :size="12" class="w-3 text-center inline-flex justify-center dd-text-muted" />
            {{ t('containerComponents.groupedViews.setGroupAction') }}
          </AppButton>
          <AppButton size="md" variant="plain" weight="medium" class="w-full text-left flex items-center gap-2 dd-text"
                  @click="selectContainer(openActionsContainer!); activeDetailTab = 'actions'; closeActionsMenu()">
            <AppIcon name="recent-updates" :size="12" class="w-3 text-center inline-flex justify-center dd-text-muted" />
            {{ t('containerComponents.groupedViews.rollbackAction') }}
          </AppButton>
          <div class="my-1" :style="{ borderTop: '1px solid var(--dd-border)' }" />
          <AppButton v-can="'admin'" size="md" variant="text-danger" weight="medium" class="w-full text-left flex items-center gap-2"
                  @click="confirmDelete(openActionsContainer); closeActionsMenu()">
            <AppIcon name="trash" :size="12" class="w-3 text-center inline-flex justify-center" />
            {{ t('containerComponents.groupedViews.deleteAction') }}
          </AppButton>
        </div>
      </Teleport>

      <!-- EMPTY STATE -->
      <EmptyState v-if="filteredContainers.length === 0 && !loading && !(error && containers.length === 0)"
                  :icon="containers.length === 0 && activeFilterCount === 0 && !filterSearch ? 'containers' : 'filter'"
                  :message="containers.length === 0 && activeFilterCount === 0 && !filterSearch
                    ? t('containerComponents.groupedViews.emptyStateUnfiltered')
                    : t('containerComponents.groupedViews.emptyState')"
                  :show-clear="activeFilterCount > 0 || !!filterSearch"
                  @clear="clearFilters" />
  </div>
</template>

<style scoped>
.inventory-list :deep([data-col-key="icon"]) {
  padding-inline: 4px 0;
}

.inventory-icon {
  display: grid;
  grid-template-columns: 16px 32px;
  align-items: center;
  gap: 4px;
}

.container-version-query {
  container-type: inline-size;
  min-width: 0;
  width: 100%;
}

.container-version-flow {
  align-items: center;
  display: flex;
  gap: 0.375rem;
  justify-content: center;
  min-width: 0;
  width: 100%;
}

.container-version-tag {
  display: inline-block;
  max-width: min(8.75rem, 48cqw);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* The current tag keeps a tighter budget than the target tag so the arrow and
   target stay visible; class-scoped because the pin glyph can precede the tag
   inside the wrapper, so :first-child no longer identifies it. */
.container-version-current .container-version-tag {
  max-width: min(6.25rem, 44cqw);
}

@container (max-width: 15rem) {
  .container-version-flow {
    flex-direction: column;
    gap: 0.125rem;
    line-height: 1.15;
  }

  .container-version-arrow {
    transform: rotate(90deg);
  }

  .container-version-tag,
  .container-version-current .container-version-tag {
    max-width: 100%;
  }
}
</style>
