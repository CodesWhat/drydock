<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { timeAgo } from '@/utils/audit-helpers';
import { useI18n } from 'vue-i18n';
import {
  applyUpdateOperationSseToHold,
  parseUpdateLifecycleSsePayload,
  parseUpdateOperationSsePayload,
  type ParsedUpdateOperationSse,
  useOperationDisplayHold,
} from '../composables/useOperationDisplayHold';
import type { Container } from '../types/container';
import { type RouteLocationRaw, useRouter } from 'vue-router';
import type { OperationChangedPayload } from '../services/sse';
import AppIconButton from '@/components/AppIconButton.vue';
import { useBreakpoints } from '../composables/useBreakpoints';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import { useToast } from '../composables/useToast';
import { ELIGIBILITY_DOCS } from '../composables/useUpdateStatus';
import { useUpdateMode } from '../composables/useUpdateMode';
import { preferences } from '../preferences/store';
import { useEventStreamStore } from '../stores/eventStream';
import { useOperationStore } from '../stores/operations';
import { ROUTES } from '../router/routes';
import { updateContainer, updateContainers } from '../services/container-actions';
import {
  formatContainerUpdateStartedCountMessage,
  formatContainersAlreadyUpToDateMessage,
  getContainerAlreadyUpToDateMessage,
  getContainerUpdateStartedMessage,
  isStaleContainerUpdateError,
  runContainerUpdateRequest,
} from '../utils/container-update';
import { errorMessage } from '../utils/error';
import { getPrimaryHardBlocker, getSoftBlockers } from '../utils/update-eligibility';
import type { ContainerStatsSummarySnapshot } from '../services/stats';
import { useGpuMonitoring } from '../composables/useGpuMonitoring';
import DashboardGpuWidget from './dashboard/components/DashboardGpuWidget.vue';
import DashboardHostStatusWidget from './dashboard/components/DashboardHostStatusWidget.vue';
import DashboardOperationsHistoryWidget from './dashboard/components/DashboardOperationsHistoryWidget.vue';
import DashboardRecentActivityWidget from './dashboard/components/DashboardRecentActivityWidget.vue';
import DashboardRecentUpdatesWidget from './dashboard/components/DashboardRecentUpdatesWidget.vue';
import DashboardResourceUsageWidget from './dashboard/components/DashboardResourceUsageWidget.vue';
import DashboardSecurityOverviewWidget from './dashboard/components/DashboardSecurityOverviewWidget.vue';
import DashboardUpdateBreakdownWidget from './dashboard/components/DashboardUpdateBreakdownWidget.vue';
import {
  collapseUnavailableGpuRows,
  placeGpuAfterUpdates,
  reorderDashboardLayout,
  restoreGpuSpace,
} from './dashboard/dashboardGridLayout';
import DashboardGrid from './dashboard/components/DashboardGrid.vue';
import {
  DASHBOARD_WIDGET_META,
  type DashboardUpdateSequenceEntry,
  type DashboardWidgetId,
  type RecentUpdateRow,
} from './dashboard/dashboardTypes';
import { useDashboardDragAutoScroll } from './dashboard/useDashboardDragAutoScroll';
import {
  getWidgetBoundsForBreakpoint,
  GRID_BREAKPOINTS,
  GRID_COLS,
  type WidgetLayoutItem,
  WIDGET_CONSTRAINTS,
} from './dashboard/dashboardWidgetLayout';
import { useDashboardComputed } from './dashboard/useDashboardComputed';
import { useDashboardData } from './dashboard/useDashboardData';
import { useDashboardOperationsHistory } from './dashboard/useDashboardOperationsHistory';
import { useDashboardRecentActivity } from './dashboard/useDashboardRecentActivity';
import { useDashboardWidgetOrder } from './dashboard/useDashboardWidgetOrder';

const { t, locale } = useI18n();
const router = useRouter();
const confirm = useConfirmDialog();
const toast = useToast();
const operationStore = useOperationStore();
const eventStream = useEventStreamStore();
const { updateMode } = useUpdateMode();
const managedUpdatesAllowed = computed(() => updateMode.value !== 'notify');
const { projectContainerDisplayState, reconcileHoldsAgainstContainers: reconcileHolds } =
  useOperationDisplayHold();
const { isMobile } = useBreakpoints();
const dashboardScrollEl = ref<HTMLElement | null>(null);
const gridMargin: [number, number] = [14, 14];
const dashboardUpdateInProgress = ref<string | null>(null);
const dashboardUpdatingById = ref<Map<string, true>>(new Map());
const dashboardUpdateAllInProgress = ref(false);
const dashboardUpdateError = ref<string | null>(null);
const dashboardPendingUpdateRows = ref<Map<string, { row: RecentUpdateRow; startedAt: number }>>(
  new Map(),
);
const dashboardUpdateSequence = ref<Map<string, DashboardUpdateSequenceEntry>>(new Map());
const dashboardPendingUpdatePollTimer = ref<ReturnType<typeof setTimeout> | null>(null);
const dashboardPendingUpdatePollInFlight = ref(false);
const dashboardPendingUpdatePollDelayMs = ref(2_000);
const DASHBOARD_PENDING_UPDATE_POLL_INTERVAL_MS = 2_000;
const DASHBOARD_PENDING_UPDATE_POLL_MAX_INTERVAL_MS = 16_000;
const DASHBOARD_PENDING_UPDATE_TIMEOUT_MS = 30_000;

function navigateTo(route: RouteLocationRaw) {
  router.push(route);
}

// Delay enabling grid transitions to prevent fly-in on initial load
const gridReady = ref(false);
let gridReadyTimer: ReturnType<typeof setTimeout> | undefined;
onMounted(() => {
  gridReadyTimer = setTimeout(() => {
    gridReady.value = true;
  }, 300);
});
onUnmounted(() => {
  clearTimeout(gridReadyTimer);
});

const {
  currentBreakpoint,
  gridInstanceKey,
  hiddenWidgets,
  onBreakpointChanged,
  editMode,
  isWidgetVisible,
  layout,
  responsiveLayouts,
  choosePreset: applyPreset,
  compactLayout: compactWidgetLayout,
  cancelEdit: restoreLayout,
  toggleEditMode,
  toggleWidgetVisibility: toggleDashboardWidgetVisibility,
} = useDashboardWidgetOrder();

const { view: gpuView } = useGpuMonitoring();
const gpuAvailable = computed(() => Boolean(gpuView.value?.sources.length));
const displayHiddenWidgets = computed<DashboardWidgetId[]>(() =>
  gpuAvailable.value ? hiddenWidgets.value : [...hiddenWidgets.value, 'gpu'],
);
const editedGpuBreakpoints = ref(new Set<string>());
const savedLayout = computed(() => {
  const breakpoint = currentBreakpoint.value;
  return (
    preferences.dashboard.gridLayouts[breakpoint] ??
    (breakpoint === 'lg' ? preferences.dashboard.gridLayout : undefined)
  );
});
const placesGpu = computed(
  () =>
    !editedGpuBreakpoints.value.has(currentBreakpoint.value) &&
    !savedLayout.value?.some((item) => item.i === 'gpu'),
);
const usesDefaultGpuLayout = computed(() => placesGpu.value && !savedLayout.value?.length);
const fitGpuRow = computed(
  () =>
    !editMode.value && usesDefaultGpuLayout.value && !displayHiddenWidgets.value.includes('gpu'),
);
const displayedLayout = computed(() => {
  if (!gpuAvailable.value) {
    return collapseUnavailableGpuRows(layout.value, displayHiddenWidgets.value);
  }
  const columns = GRID_COLS[currentBreakpoint.value]!;
  if (!placesGpu.value) {
    return restoreGpuSpace(layout.value, columns, displayHiddenWidgets.value);
  }
  return placeGpuAfterUpdates(
    layout.value,
    columns,
    displayHiddenWidgets.value,
    usesDefaultGpuLayout.value,
  );
});

function updateDashboardLayout(next: WidgetLayoutItem[]) {
  editedGpuBreakpoints.value.add(currentBreakpoint.value);
  layout.value = next;
}

function keepEditedLayout() {
  if (gpuAvailable.value && placesGpu.value) {
    layout.value = [...displayedLayout.value];
  }
  // Visibility changes and compaction repack every breakpoint.
  editedGpuBreakpoints.value = new Set(Object.keys(GRID_COLS));
}

function toggleWidgetVisibility(id: DashboardWidgetId) {
  keepEditedLayout();
  toggleDashboardWidgetVisibility(id);
}

function compactLayout() {
  keepEditedLayout();
  compactWidgetLayout();
}

function choosePreset(preset: Parameters<typeof applyPreset>[0]) {
  editedGpuBreakpoints.value = new Set(preset === 'default' ? [] : Object.keys(GRID_COLS));
  applyPreset(preset);
}

function cancelEdit() {
  editedGpuBreakpoints.value.clear();
  restoreLayout();
}

const layoutWithBreakpointBounds = computed(() =>
  displayedLayout.value.map((item) => ({
    ...item,
    breakpointBounds: getWidgetBoundsForBreakpoint(
      item.i as DashboardWidgetId,
      currentBreakpoint.value,
    ),
  })),
);

const { handleDashboardGridPointerDown, stopDashboardDragAutoScroll } = useDashboardDragAutoScroll({
  editMode,
  dashboardScrollEl,
});

// Widget panel visibility (separate from edit mode so it's opt-in on mobile)
const showWidgetPanel = ref(false);

function handleToggleEditMode() {
  if (editMode.value && gpuAvailable.value && displayedLayout.value !== layout.value) {
    updateDashboardLayout([...displayedLayout.value]);
  }
  toggleEditMode();
  if (!editMode.value) editedGpuBreakpoints.value.clear();
  if (!editMode.value) {
    stopDashboardDragAutoScroll();
  }
  // On desktop, auto-open panel when entering edit mode; on mobile, leave it closed
  showWidgetPanel.value = editMode.value && !isMobile.value;
}

function toggleWidgetPanel() {
  showWidgetPanel.value = !showWidgetPanel.value;
}

function closeWidgetPanel() {
  showWidgetPanel.value = false;
}

// Exit edit mode on Escape key
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && editMode.value) {
    stopDashboardDragAutoScroll();
    cancelEdit();
    showWidgetPanel.value = false;
  }
}
onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
});

const EMPTY_SUMMARY: ContainerStatsSummarySnapshot = {
  timestamp: '',
  watchedCount: 0,
  avgCpuPercent: 0,
  totalMemoryUsageBytes: 0,
  totalMemoryLimitBytes: 0,
  totalMemoryPercent: 0,
  topCpu: [],
  topMemory: [],
};

const {
  agents,
  containerSummary,
  summary,
  containers,
  error,
  fetchDashboardData,
  loading,
  maintenanceCountdownNow,
  recentStatusByContainer,
  recentStatusByIdentity,
  registries,
  serverInfo,
  triggers,
  watchers,
  approvalPendingCount,
  oldestApprovals,
} = useDashboardData();

const {
  entries: recentActivityEntries,
  error: recentActivityError,
  loading: recentActivityLoading,
  refresh: refreshRecentActivity,
} = useDashboardRecentActivity({ enabled: computed(() => isWidgetVisible('recent-activity')) });

const {
  error: operationsHistoryError,
  loading: operationsHistoryLoading,
  refresh: retryHistory,
  range: operationsHistoryRange,
  summary: operationsHistorySummary,
} = useDashboardOperationsHistory({
  enabled: computed(() => isWidgetVisible('operations-history')),
});

const {
  recentUpdates,
  securityCleanCount,
  securityIssueCount,
  securityNotScannedCount,
  securitySeverityTotals,
  securityTotalCount,
  servers,
  showSecuritySeverityBreakdown,
  stats,
  totalUpdates,
  updateBreakdownBuckets,
  vulnerabilities,
} = useDashboardComputed({
  agents,
  approvalPendingCount,
  containerSummary,
  containers,
  hidePinned: computed(() => preferences.containers.filters.hidePinned),
  maintenanceCountdownNow,
  recentStatusByContainer,
  recentStatusByIdentity,
  registries,
  serverInfo,
  triggers,
  watchers,
  // Project held containers through the snapshot so the Updates Available
  // widget's detectedAt-based sort sees the pre-update timestamp even while
  // the backend transiently clears updateAvailable/updateDetectedAt during
  // the active update window (#291 symptom 1).
  projectContainerForRecentUpdates: (container: Container) =>
    projectContainerDisplayState(container),
});

const pendingUpdates = computed(() =>
  recentUpdates.value.filter(
    (row) =>
      row.status === 'pending' &&
      !row.blocked &&
      !dashboardUpdateSequence.value.has(getDashboardRecentUpdateSequenceKey(row)),
  ),
);

// recentUpdates is projected through projectContainerDisplayState in
// useDashboardComputed so held containers retain their
// in-progress operation + sortSnapshot across the full hold window, including the
// 1.5s settle window after a terminal SSE arrives. The dashboardPendingUpdateRows
// ghost merge below is the rc.9-era fallback for when the container drops out
// of containers.value entirely mid-recreate; the hold-based projection
// subsumes it once the SSE active path is in use, and commit-4 removes it.
const displayRecentUpdates = computed<RecentUpdateRow[]>(() => {
  const liveRowIdentityKeys = new Set(
    recentUpdates.value.map((row) => getDashboardRecentUpdateReconciliationKey(row)),
  );
  const ghosts = [...dashboardPendingUpdateRows.value.values()]
    .filter(({ row }) => !liveRowIdentityKeys.has(getDashboardRecentUpdateReconciliationKey(row)))
    .map(({ row }) => row);
  return [...recentUpdates.value, ...ghosts];
});

function getDashboardRecentUpdateSequenceKey(
  row: Pick<RecentUpdateRow, 'id' | 'identityKey' | 'name'>,
): string {
  return row.id || row.identityKey || row.name;
}

function getDashboardRecentUpdateReconciliationKey(
  row: Pick<RecentUpdateRow, 'identityKey' | 'id' | 'name'>,
): string {
  return row.identityKey || row.id || row.name;
}

function getDashboardContainerReconciliationKey(container: {
  identityKey?: string;
  id?: string;
  name?: string;
}): string {
  return container.identityKey || container.id || container.name || '';
}

function stopDashboardPendingUpdatePolling() {
  if (!dashboardPendingUpdatePollTimer.value) {
    dashboardPendingUpdatePollDelayMs.value = DASHBOARD_PENDING_UPDATE_POLL_INTERVAL_MS;
    return;
  }
  clearTimeout(dashboardPendingUpdatePollTimer.value);
  dashboardPendingUpdatePollTimer.value = null;
  dashboardPendingUpdatePollDelayMs.value = DASHBOARD_PENDING_UPDATE_POLL_INTERVAL_MS;
}

function hasDashboardTrackedUpdates() {
  return dashboardPendingUpdateRows.value.size > 0 || dashboardUpdateSequence.value.size > 0;
}

function getVisibleDashboardTrackedUpdateKeys() {
  const keys = new Set(recentUpdates.value.map((row) => getDashboardRecentUpdateSequenceKey(row)));
  for (const { row } of dashboardPendingUpdateRows.value.values()) {
    keys.add(getDashboardRecentUpdateSequenceKey(row));
  }
  return keys;
}

function startDashboardPendingUpdateTracking() {
  if (!hasDashboardTrackedUpdates()) {
    stopDashboardPendingUpdatePolling();
    return;
  }
  stopDashboardPendingUpdatePolling();
  dashboardPendingUpdatePollDelayMs.value = DASHBOARD_PENDING_UPDATE_POLL_INTERVAL_MS;
  startDashboardPendingUpdatePolling();
}

function syncDashboardUpdateSequenceValue(rowKeys: string[], acceptedRowKeys: string[]) {
  const next = new Map(dashboardUpdateSequence.value);
  for (const key of rowKeys) {
    next.delete(key);
  }
  for (const [index, key] of acceptedRowKeys.entries()) {
    next.set(key, {
      position: index + 1,
      total: acceptedRowKeys.length,
    });
  }
  dashboardUpdateSequence.value = next;
}

function pruneDashboardUpdateSequence() {
  const visibleKeys = getVisibleDashboardTrackedUpdateKeys();
  if (dashboardUpdateAllInProgress.value && visibleKeys.size === 0) {
    return;
  }
  const next = new Map(dashboardUpdateSequence.value);
  for (const key of dashboardUpdateSequence.value.keys()) {
    if (!visibleKeys.has(key)) {
      next.delete(key);
    }
  }
  dashboardUpdateSequence.value = next;
}

function clearDashboardPendingUpdateRow(key: string) {
  dashboardPendingUpdateRows.value.delete(key);
  pruneDashboardUpdateSequence();
}

function pruneDashboardPendingUpdateRows(now: number = Date.now()) {
  const liveContainerIdentityKeys = new Set(
    containers.value
      .map((container) => getDashboardContainerReconciliationKey(container))
      .filter((key) => key.length > 0),
  );
  for (const [key, pendingRow] of dashboardPendingUpdateRows.value.entries()) {
    if (
      liveContainerIdentityKeys.has(key) ||
      now - pendingRow.startedAt > DASHBOARD_PENDING_UPDATE_TIMEOUT_MS
    ) {
      clearDashboardPendingUpdateRow(key);
    }
  }
  pruneDashboardUpdateSequence();
  if (!hasDashboardTrackedUpdates()) {
    stopDashboardPendingUpdatePolling();
  }
}

function pruneGhostsForOperation(
  operation: Pick<OperationChangedPayload, 'containerId' | 'newContainerId' | 'containerName'>,
) {
  // Build a set of all identifiers from the operation payload for matching
  const operationIdentifiers = new Set<string>(
    [operation.containerId, operation.newContainerId, operation.containerName].filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    ),
  );
  if (operationIdentifiers.size === 0) {
    return;
  }
  // A ghost row matches when any of the stored row's identifiers (map key, id,
  // name, or identityKey) appears in the operation's identifier set.
  for (const [key, { row }] of dashboardPendingUpdateRows.value.entries()) {
    const rowIdentifiers = new Set<string>(
      [key, row.id, row.name, row.identityKey].filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      ),
    );
    const matches = [...rowIdentifiers].some((v) => operationIdentifiers.has(v));
    if (matches) {
      clearDashboardPendingUpdateRow(key);
    }
  }
  // Also clear optimistic updating state for this operation
  const nextUpdating = new Map(dashboardUpdatingById.value);
  for (const id of operationIdentifiers) {
    nextUpdating.delete(id);
  }
  dashboardUpdatingById.value = nextUpdating;
}

async function pollDashboardPendingUpdateRows() {
  if (dashboardPendingUpdatePollInFlight.value) {
    return;
  }
  dashboardPendingUpdatePollInFlight.value = true;
  try {
    await fetchDashboardData({ background: true });
  } finally {
    pruneDashboardPendingUpdateRows();
    dashboardPendingUpdatePollInFlight.value = false;
    if (hasDashboardTrackedUpdates()) {
      dashboardPendingUpdatePollDelayMs.value =
        dashboardUpdateSequence.value.size > 0 || pendingUpdates.value.length > 0
          ? DASHBOARD_PENDING_UPDATE_POLL_INTERVAL_MS
          : Math.min(
              dashboardPendingUpdatePollDelayMs.value * 2,
              DASHBOARD_PENDING_UPDATE_POLL_MAX_INTERVAL_MS,
            );
      startDashboardPendingUpdatePolling();
    }
  }
}

function startDashboardPendingUpdatePolling() {
  if (dashboardPendingUpdatePollTimer.value) {
    return;
  }
  dashboardPendingUpdatePollTimer.value = setTimeout(() => {
    dashboardPendingUpdatePollTimer.value = null;
    void pollDashboardPendingUpdateRows();
  }, dashboardPendingUpdatePollDelayMs.value);
}

function capturePendingDashboardRows(rows: RecentUpdateRow[]) {
  const liveContainerIdentityKeys = new Set(
    containers.value
      .map((container) => getDashboardContainerReconciliationKey(container))
      .filter((key) => key.length > 0),
  );
  for (const row of rows) {
    const key = getDashboardRecentUpdateReconciliationKey(row);
    if (!key || liveContainerIdentityKeys.has(key)) {
      continue;
    }
    const existing = dashboardPendingUpdateRows.value.get(key);
    dashboardPendingUpdateRows.value.set(key, {
      row: {
        ...row,
        status: 'updating',
      },
      startedAt: existing?.startedAt ?? Date.now(),
    });
  }
  pruneDashboardPendingUpdateRows();
  startDashboardPendingUpdateTracking();
}

// Stat card data lookup by widget id
const statById = computed(() => {
  const map = new Map<string, (typeof stats.value)[number]>();
  for (const s of stats.value) map.set(s.id, s);
  const approvals = map.get('stat-approvals');
  const oldest = oldestApprovals?.value[0];
  if (approvals && oldest) {
    const age = timeAgo(oldest.createdAt, locale.value, t);
    map.set(approvals.id, {
      ...approvals,
      detail: t('dashboardView.stats.oldestApproval', { age }),
    });
  }
  const updates = map.get('stat-updates');
  if (updates) {
    const expanded = pendingUpdates.value.slice(0, 3).map((row) => row.name + ' → ' + row.newVer);
    map.set(updates.id, { ...updates, expanded });
  }
  return map;
});

// Watches both the containers ref itself (fires on the full-reload path's
// containers.value = mapped reassignment, e.g. applyFetchedDashboardData) and
// its length (fires on the SSE patch pipeline's in-place push/splice for
// added/removed rows in useDashboardData's applyDashboardContainerPatch,
// which never replaces the array reference so a reference-only watch misses
// them). pruneDashboardPendingUpdateRows/pruneDashboardUpdateSequence only
// care about container-list *membership* -- is a given identity key now live
// -- which push/splice fully cover; an in-place Object.assign field patch to
// an already-present row doesn't change membership, so it doesn't need to
// retrigger this watcher. Not { deep: true }: identical rationale to
// ContainersView.vue's sibling watch on its own containers ref.
watch([() => containers.value, () => containers.value.length], () => {
  pruneDashboardPendingUpdateRows();
  pruneDashboardUpdateSequence();
});

function findDashboardContainerForOperationTarget(target: {
  containerId?: string;
  newContainerId?: string;
  containerName?: string;
}): Container | undefined {
  for (const container of containers.value) {
    if (
      (target.containerId && container.id === target.containerId) ||
      (target.newContainerId && container.id === target.newContainerId) ||
      (target.containerName && container.name === target.containerName)
    ) {
      return container;
    }
  }
  return undefined;
}

function applyDashboardParsedOperationSse(parsed: ParsedUpdateOperationSse) {
  return applyUpdateOperationSseToHold({
    parsed,
    resolveContainer: findDashboardContainerForOperationTarget,
    // A list-seeded row operation goes stale once its operation ends, so
    // the hold takes its prior operation from the operations store instead.
    resolvePreviousOperation: (container) => operationStore.getOperationForContainer(container),
    // DashboardView doesn't mutate container rows — the widget projects held
    // containers through projectContainerDisplayState, so reactivity flows from
    // the hold map into the derived computed.
    onTerminalEvent: () => {
      pruneGhostsForOperation({
        containerId: parsed.containerId,
        newContainerId: parsed.newContainerId,
        containerName: parsed.containerName,
      });
    },
  });
}

function applyDashboardOperationSse(payload: unknown) {
  const parsed = parseUpdateOperationSsePayload(payload);
  if (!parsed) {
    return;
  }
  applyDashboardParsedOperationSse(parsed);
}

// Every fetch (initial, poll, realtime refresh) seeds the operations store and
// then reassigns containers.value, so a reference-only watch is a
// reconcile-after-fetch. A replayed or missed terminal state releases its
// display hold here. In-place SSE patches deliberately do not trigger this:
// operation state no longer lives on the rows.
watch(containers, () => {
  // The store lookup ignores the display hold, otherwise a held container
  // would always read as active and a missed terminal would never release.
  reconcileHolds(containers.value, Date.now(), undefined, (candidate) =>
    operationStore.isContainerUpdateActive(candidate, { ignoreHold: true }),
  );
});

function handleDashboardSseUpdateApplied(payload: unknown) {
  const parsed = parseUpdateLifecycleSsePayload(payload, 'succeeded');
  if (!parsed) {
    return;
  }
  // Toast emission lives in useGlobalUpdateToast (App.vue). This handler only
  // runs the dashboard-specific row state updates (hold release + ghost prune).
  applyDashboardParsedOperationSse(parsed);
}

function handleDashboardSseUpdateFailed(payload: unknown) {
  const parsed = parseUpdateLifecycleSsePayload(payload, 'failed');
  if (!parsed) {
    return;
  }
  applyDashboardParsedOperationSse(parsed);
}

let unsubscribeDashboardEventStream: Array<() => void> = [];

onMounted(() => {
  // The operations store applies these events after this subscriber, so
  // resolvePreviousOperation still sees the operation as it was before the event.
  unsubscribeDashboardEventStream = [
    eventStream.subscribe('update-operation-changed', applyDashboardOperationSse),
    eventStream.subscribe('update-applied', handleDashboardSseUpdateApplied),
    eventStream.subscribe('update-failed', handleDashboardSseUpdateFailed),
  ];
});

onUnmounted(() => {
  for (const unsubscribe of unsubscribeDashboardEventStream) {
    unsubscribe();
  }
  unsubscribeDashboardEventStream = [];
  stopDashboardPendingUpdatePolling();
});

// Widget metadata for customize panel
const allWidgetMeta = computed(() =>
  DASHBOARD_WIDGET_META.filter((item) => item.id !== 'gpu' || gpuAvailable.value),
);
const visibleWidgets = computed(() =>
  displayedLayout.value
    .filter((item) => !displayHiddenWidgets.value.includes(item.i))
    .sort((a, b) => a.y - b.y || a.x - b.x),
);
function moveTo(id: DashboardWidgetId, event: Event) {
  const target = visibleWidgets.value[Number((event.target as HTMLSelectElement).value)];
  if (!target) return;
  updateDashboardLayout(
    reorderDashboardLayout(
      displayedLayout.value,
      id,
      target.i,
      GRID_COLS[currentBreakpoint.value]!,
      { hiddenIds: displayHiddenWidgets.value },
    ),
  );
}
function discardLayout() {
  stopDashboardDragAutoScroll();
  cancelEdit();
  closeWidgetPanel();
}

function widgetSizes(id: DashboardWidgetId): string[] {
  const meta = DASHBOARD_WIDGET_META.find((w) => w.id === id);
  if (!meta) return ['M'];
  if (meta.category === 'stat') return ['S'];
  const bounds = WIDGET_CONSTRAINTS[id];
  const sizes: string[] = [];
  // Can it shrink to compact/stat-card size?
  if (bounds.minW <= 3 && bounds.minH <= 4) sizes.push('S');
  // Standard widget
  sizes.push('M');
  // Can it stretch wide?
  if (meta.canStretch || bounds.maxW >= 8) sizes.push('L');
  return sizes;
}

function sizeColor(size: string): { bg: string; fg: string } {
  if (size === 'S') return { bg: 'var(--dd-info-muted)', fg: 'var(--dd-info-text)' };
  if (size === 'L') return { bg: 'var(--dd-warning-muted)', fg: 'var(--dd-warning-text)' };
  return { bg: 'var(--dd-neutral-muted)', fg: 'var(--dd-neutral-text)' };
}

// The label replaces the card's text for screen readers, so it has to carry the detail line too.
function statAriaLabel(id: DashboardWidgetId) {
  const stat = statById.value.get(id);
  const name = `${stat?.label ?? ''}: ${stat?.value ?? ''}`;
  return stat?.detail ? `${name}, ${stat.detail}` : name;
}

function handleStatClick(id: DashboardWidgetId) {
  if (editMode.value) return;
  const route = statById.value.get(id)?.route;
  if (route) navigateTo(route);
}

// Check if a widget is a stat card
function isStatWidget(id: string): boolean {
  return id.startsWith('stat-');
}

function confirmDashboardUpdate(row: RecentUpdateRow) {
  if (!managedUpdatesAllowed.value) {
    toast.warning(t('containerComponents.updateStatus.summary.notify'));
    return;
  }
  const hardBlocker = getPrimaryHardBlocker(row.updateEligibility);
  if (row.blocked || hardBlocker) {
    toast.warning(hardBlocker?.message ?? t('dashboardView.recentUpdates.securityBlocked'));
    return;
  }
  const softBlockers = getSoftBlockers(row.updateEligibility);
  let message = t('dashboardView.confirm.updateContainer.message', { name: row.name });
  if (softBlockers.length > 0) {
    const list = softBlockers.map((blocker) => `• ${blocker.message}`).join('\n');
    message += t('containerComponents.confirmDialogs.update.softBlockerSuffix', { list });
  }
  confirm.require({
    header: t('dashboardView.confirm.updateContainer.header'),
    ...(gpuView.value?.data.some((gpu) =>
      gpu.containers.some((container) => container.id === row.id),
    )
      ? { gpuContainerId: row.id }
      : {}),
    message,
    severity: 'warn',
    acceptLabel:
      softBlockers.length > 0
        ? t('containerComponents.confirmDialogs.update.acceptLabelOverride')
        : t('dashboardView.confirm.updateContainer.accept'),
    rejectLabel: t('common.cancel'),
    link:
      softBlockers.length > 0
        ? {
            href: ELIGIBILITY_DOCS,
            label: t('containerComponents.confirmDialogs.update.softBlockerLearnMore'),
          }
        : undefined,
    accept: async () => {
      if (!managedUpdatesAllowed.value) {
        toast.warning(t('containerComponents.updateStatus.summary.notify'));
        return;
      }
      dashboardUpdateInProgress.value = row.id;
      dashboardUpdateError.value = null;
      // Optimistic state: mark this row as updating immediately, before the API
      // call resolves, so the badge appears on click rather than after the next
      // dashboard refetch (Defect 1).
      const nextUpdating = new Map(dashboardUpdatingById.value);
      nextUpdating.set(row.id, true);
      dashboardUpdatingById.value = nextUpdating;
      try {
        const result = await runContainerUpdateRequest({
          request: () => updateContainer(row.id),
          onAccepted: async () => {
            // Background refresh — don't flip `loading` and unmount the grid,
            // which would cause the whole dashboard to fly back in.
            await fetchDashboardData({ background: true });
            capturePendingDashboardRows([row]);
          },
          onStale: async () => {
            await fetchDashboardData({ background: true });
          },
          isStaleError: isStaleContainerUpdateError,
        });
        if (result === 'accepted') {
          toast.success(getContainerUpdateStartedMessage(row.name, t));
        } else {
          // Stale/up-to-date: clear optimistic state immediately since no update started
          const next = new Map(dashboardUpdatingById.value);
          next.delete(row.id);
          dashboardUpdatingById.value = next;
          toast.info(getContainerAlreadyUpToDateMessage(row.name, t));
        }
      } catch (e: unknown) {
        // Clear optimistic state on error so the row returns to its normal state
        const next = new Map(dashboardUpdatingById.value);
        next.delete(row.id);
        dashboardUpdatingById.value = next;
        dashboardUpdateError.value =
          errorMessage(e, '') || t('dashboardView.toast.updateError', { name: row.name });
      } finally {
        dashboardUpdateInProgress.value = null;
      }
    },
  });
}

function confirmDashboardUpdateAll() {
  if (!managedUpdatesAllowed.value) {
    toast.warning(t('containerComponents.updateStatus.summary.notify'));
    return;
  }
  confirm.require({
    header: t('dashboardView.confirm.updateAll.header'),
    message: t('dashboardView.confirm.updateAll.message', { count: pendingUpdates.value.length }),
    severity: 'warn',
    acceptLabel: t('dashboardView.confirm.updateAll.accept'),
    rejectLabel: t('common.cancel'),
    accept: async () => {
      if (!managedUpdatesAllowed.value) {
        toast.warning(t('containerComponents.updateStatus.summary.notify'));
        return;
      }
      const pendingRowsSnapshot = pendingUpdates.value.filter((row) => !row.blocked);
      dashboardUpdateAllInProgress.value = true;
      dashboardUpdateError.value = null;
      const snapshotRowKeys = pendingRowsSnapshot.map((row) =>
        getDashboardRecentUpdateSequenceKey(row),
      );
      let acceptedRowKeys: string[] = [];
      syncDashboardUpdateSequenceValue(snapshotRowKeys, snapshotRowKeys);
      startDashboardPendingUpdateTracking();
      try {
        const response = await updateContainers(pendingRowsSnapshot.map((row) => row.id));
        const acceptedIds = new Set(response.accepted.map((accepted) => accepted.containerId));
        acceptedRowKeys = pendingRowsSnapshot
          .filter((row) => acceptedIds.has(row.id))
          .map((row) => getDashboardRecentUpdateSequenceKey(row));
        syncDashboardUpdateSequenceValue(snapshotRowKeys, acceptedRowKeys);

        const successfulRows = pendingRowsSnapshot.filter((row) => acceptedIds.has(row.id));
        const staleRows: RecentUpdateRow[] = [];
        let firstRejectedUpdate: unknown;

        for (const rejected of response.rejected) {
          const row = pendingRowsSnapshot.find(
            (candidate) => candidate.id === rejected.containerId,
          );
          if (!row) {
            continue;
          }
          if (isStaleContainerUpdateError(rejected.message)) {
            staleRows.push(row);
            continue;
          }
          if (!firstRejectedUpdate) {
            firstRejectedUpdate = rejected.message;
          }
        }

        await fetchDashboardData({ background: true });
        capturePendingDashboardRows(successfulRows);
        if (successfulRows.length > 0) {
          toast.success(formatContainerUpdateStartedCountMessage(successfulRows.length, t));
        }
        if (staleRows.length > 0) {
          toast.info(
            staleRows.length === 1
              ? getContainerAlreadyUpToDateMessage(staleRows[0]!.name, t)
              : formatContainersAlreadyUpToDateMessage(staleRows.length, t),
          );
        }
        if (firstRejectedUpdate) {
          dashboardUpdateError.value = errorMessage(
            firstRejectedUpdate,
            t('dashboardView.toast.updateAllError'),
          );
        }
      } catch (e: unknown) {
        dashboardUpdateError.value = errorMessage(e, '') || t('dashboardView.toast.updateAllError');
      } finally {
        if (acceptedRowKeys.length === 0) {
          syncDashboardUpdateSequenceValue(snapshotRowKeys, []);
          pruneDashboardUpdateSequence();
          if (!hasDashboardTrackedUpdates()) stopDashboardPendingUpdatePolling();
        }
        dashboardUpdateAllInProgress.value = false;
      }
    },
  });
}
</script>

<template>
  <div class="flex flex-col flex-1 min-h-0 -ml-4 -mr-2 -my-4 sm:-ml-6 sm:-mr-[9px] sm:-my-6">
    <div class="flex gap-2 min-w-0 flex-1 min-h-0">
    <!-- Main dashboard content -->
    <div ref="dashboardScrollEl" class="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden px-2 py-1 sm:pl-7 sm:pr-6 sm:py-6 dd-touch-scroll">
      <div v-if="loading" class="flex items-center justify-center py-16">
        <div class="text-sm dd-text-muted">{{ t('dashboardView.loading') }}</div>
      </div>

      <div v-else-if="error" class="flex flex-col items-center justify-center py-16">
        <div class="text-sm font-medium dd-text-danger mb-2">{{ t('dashboardView.loadFailed') }}</div>
        <div class="text-xs dd-text-muted">{{ error }}</div>
        <AppButton
          size="none" variant="plain" weight="none"
          class="mt-4 px-3 py-1.5 dd-rounded text-2xs-plus font-semibold transition-colors dd-bg-elevated dd-text enabled:hover:inset-ring enabled:hover:inset-ring-current/40"
          @click="fetchDashboardData">
          {{ t('common.retry') }}
        </AppButton>
      </div>

      <template v-else>
        <!-- Pencil icon teleported to breadcrumb header -->
        <Teleport to="#breadcrumb-actions">
          <div class="flex items-center gap-1 min-[360px]:gap-2 min-[360px]:ps-2">
            <AppIconButton
              v-if="editMode && !showWidgetPanel"
              data-test="dashboard-widget-panel-toggle"
              icon="ph:sliders-horizontal"
              size="xs"
              variant="muted"
              :tooltip="t('dashboardView.editToggle.showWidgetPanel')"
              @click="toggleWidgetPanel" />
            <AppIconButton
              data-test="dashboard-edit-toggle"
              :icon="editMode ? 'check' : 'ph:pencil-simple'"
              size="xs"
              :variant="editMode ? 'plain' : 'muted'"
              :class="{ 'dd-bg-elevated dd-text': editMode }"
              :tooltip="editMode ? t('dashboardView.editToggle.doneCustomizing') : t('dashboardView.editToggle.customize')"
              @click="handleToggleEditMode" />
          </div>
        </Teleport>

        <!-- Grid Layout -->
        <DashboardGrid
          :key="gridInstanceKey"
          @update:layout="updateDashboardLayout"
          @pointerdown.capture="handleDashboardGridPointerDown"
          @breakpoint-changed="onBreakpointChanged"
          :columns="GRID_COLS[currentBreakpoint]"
          :row-height="24"
          :fit-content-widget="fitGpuRow ? 'gpu' : undefined"
          :margin="gridMargin"
          :responsive-layouts="responsiveLayouts"
          :breakpoints="GRID_BREAKPOINTS"
          :layout="layoutWithBreakpointBounds"
          :hidden-items="displayHiddenWidgets"
          :current-breakpoint="currentBreakpoint"
          :resize-label="t('dashboardView.resizeWidget')"
          :editable="editMode"
          :class="{ 'dd-grid-ready': gridReady }">
          <template #item="{ item }">

            <!-- Stat Cards -->
            <component
              :is="!editMode && statById.get(item.i as DashboardWidgetId)?.route ? 'button' : 'div'"
              v-if="isStatWidget(item.i)"
              :type="!editMode && statById.get(item.i as DashboardWidgetId)?.route ? 'button' : undefined"
              :aria-label="statAriaLabel(item.i as DashboardWidgetId)"
              class="stat-card dd-rounded px-2.5 py-1.5 text-start relative w-full overflow-y-auto break-words @container/stat sm:px-3.5"
              :class="[
                editMode ? 'm-[3px] h-[calc(100%-6px)]' : 'h-full',
                !editMode && statById.get(item.i as DashboardWidgetId)?.route ? 'cursor-pointer hover:dd-bg-elevated' : '',
              ]"
              :style="{ backgroundColor: 'var(--dd-bg-card)' }"
              @click="handleStatClick(item.i as DashboardWidgetId)">
              <div v-if="editMode" class="drag-handle dd-drag-handle absolute top-1.5 left-1/2 -translate-x-1/2 z-10" v-tooltip.top="t('dashboardView.dragToReorder')">
                <AppIcon name="ph:dots-six" :size="14" />
              </div>
              <div class="flex items-center justify-between gap-1">
                <span class="text-2xs-plus leading-tight font-semibold dd-text-muted">
                  <span :class="statById.get(item.i)?.shortLabel ? '@max-[11rem]/stat:hidden' : ''">{{ statById.get(item.i)?.label }}</span>
                  <span v-if="statById.get(item.i)?.shortLabel" class="hidden @max-[11rem]/stat:inline">{{ statById.get(item.i)?.shortLabel }}</span>
                </span>
                <div class="w-7 h-7 shrink-0 dd-rounded flex items-center justify-center @max-[11rem]/stat:hidden"
                     :style="{ backgroundColor: statById.get(item.i as DashboardWidgetId)?.colorMuted, color: statById.get(item.i as DashboardWidgetId)?.color }">
                  <AppIcon :name="statById.get(item.i as DashboardWidgetId)?.icon ?? 'dashboard'" :size="20" />
                </div>
              </div>
              <div class="text-2xl leading-tight font-bold dd-text">
                {{ statById.get(item.i as DashboardWidgetId)?.value }}
              </div>
              <div v-if="statById.get(item.i as DashboardWidgetId)?.detail" class="mt-1 text-2xs leading-tight font-medium dd-text-muted">
                {{ statById.get(item.i)?.detail }}
              </div>
              <div v-if="item.i === 'stat-approvals' && item.h > 3" class="mt-1 text-xs dd-text">
                <div v-for="row in oldestApprovals?.slice(0, item.h - 3)" :key="row.id" class="flex items-center gap-1">
                  <ContainerIcon :icon="containers.find(container => container.id === row.containerId)?.icon || row.image" :size="16" />
                  <span class="truncate flex-1" :title="row.containerName">{{ row.containerName }}</span>
                  <time class="shrink-0" :datetime="row.createdAt">{{ timeAgo(row.createdAt, locale, t) }}</time>
                </div>
              </div>
              <div v-else-if="item.h > 3" class="mt-1 text-xs dd-text">
                <div v-for="(line, index) in statById.get(item.i)?.expanded?.slice(0, item.h - 3)" :key="index" class="truncate" :title="line">{{ line }}</div>
              </div>
            </component>

            <!-- Grid Widgets -->
            <DashboardRecentUpdatesWidget
              v-else-if="item.i === 'recent-updates'"
              class="h-full"
              :recent-updates="displayRecentUpdates"
              :pending-updates-count="pendingUpdates.length"
              :dashboard-update-error="dashboardUpdateError"
              :dashboard-update-in-progress="dashboardUpdateInProgress"
              :dashboard-updating-by-id="dashboardUpdatingById"
              :dashboard-update-all-in-progress="dashboardUpdateAllInProgress"
              :dashboard-update-sequence="dashboardUpdateSequence"
              :edit-mode="editMode"
              :updates-allowed="managedUpdatesAllowed"
              @confirm-update="confirmDashboardUpdate"
              @confirm-update-all="confirmDashboardUpdateAll"
              @open-container="navigateTo({ path: ROUTES.CONTAINERS, query: { containerIds: $event.id } })"
              @view-all="navigateTo({ path: ROUTES.CONTAINERS, query: { filterKind: 'any' } })" />

            <DashboardGpuWidget
              v-else-if="item.i === 'gpu' && gpuView && gpuAvailable"
              :view="gpuView"
              :fit-content="fitGpuRow"
              :edit-mode="editMode" />
            <DashboardSecurityOverviewWidget
              v-else-if="item.i === 'security-overview'"
              class="h-full"
              :security-clean-count="securityCleanCount"
              :security-issue-count="securityIssueCount"
              :security-not-scanned-count="securityNotScannedCount"
              :security-severity-totals="securitySeverityTotals"
              :security-total-count="securityTotalCount"
              :show-security-severity-breakdown="showSecuritySeverityBreakdown"
              :vulnerabilities="vulnerabilities"
              :edit-mode="editMode"
              @view-all="navigateTo(ROUTES.SECURITY)" />

            <DashboardResourceUsageWidget
              v-else-if="item.i === 'resource-usage'"
              class="h-full"
              :summary="summary ?? EMPTY_SUMMARY"
              :edit-mode="editMode"
              @view-all="navigateTo(ROUTES.CONTAINERS)" />

            <DashboardHostStatusWidget
              v-else-if="item.i === 'host-status'"
              class="h-full"
              :servers="servers"
              :edit-mode="editMode"
              @view-all="navigateTo(ROUTES.SERVERS)" />

            <DashboardRecentActivityWidget
              v-else-if="item.i === 'recent-activity'"
              class="h-full"
              :entries="recentActivityEntries"
              :error="recentActivityError"
              :loading="recentActivityLoading"
              @retry="refreshRecentActivity()"
              :edit-mode="editMode"
              @open-entry="navigateTo({ path: ROUTES.AUDIT, query: { container: $event.containerName } })"
              @view-all="navigateTo(ROUTES.AUDIT)" />

            <DashboardOperationsHistoryWidget
              v-else-if="item.i === 'operations-history'"
              v-model:range="operationsHistoryRange"
              class="h-full"
              :summary="operationsHistorySummary"
              :error="operationsHistoryError"
              :loading="operationsHistoryLoading"
              @retry="retryHistory"
              :edit-mode="editMode" />

            <DashboardUpdateBreakdownWidget
              v-else-if="item.i === 'update-breakdown'"
              class="h-full"
              :total-updates="totalUpdates"
              :update-breakdown-buckets="updateBreakdownBuckets"
              :edit-mode="editMode"
              @view-all="navigateTo({ path: ROUTES.CONTAINERS, query: { filterKind: 'any' } })" />
          </template>
        </DashboardGrid>
      </template>
    </div>

    <!-- Customize panel: mobile overlay backdrop -->
    <div v-if="showWidgetPanel && isMobile"
         class="fixed inset-0 bg-black/50 z-40"
         @click="closeWidgetPanel" />

    <!-- Customize panel -->
    <aside
      v-if="showWidgetPanel"
      class="fixed z-50 shrink-0 flex flex-col dd-rounded overflow-hidden shadow-xl"
      :class="isMobile ? 'bottom-0 inset-x-0' : 'top-16 end-3'"
      :style="{
        width: isMobile ? '100%' : '20rem',
        minWidth: isMobile ? undefined : '20rem',
        maxWidth: isMobile ? '100%' : undefined,
        backgroundColor: 'var(--dd-bg-card)',
        height: isMobile ? '85dvh' : 'min(44rem, calc(100dvh - 5rem))',
      }">
      <div class="shrink-0 px-4 py-3 flex items-center justify-between"
           :style="{ borderBottom: '1px solid var(--dd-border)' }">
        <div class="flex items-center gap-2">
          <AppIcon name="ph:pencil-simple" :size="12" class="dd-text-muted" />
          <span class="text-2xs-plus font-semibold dd-text">{{ t('dashboardView.widgetPanel.title') }}</span>
        </div>
        <AppIconButton
          icon="xmark"
          size="xs"
          variant="muted"
          :tooltip="t('dashboardView.widgetPanel.closePanel')"
          :aria-label="t('dashboardView.widgetPanel.closePanel')"
          @click="closeWidgetPanel" />
      </div>

      <div class="flex-1 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll p-3 space-y-1">
        <div class="flex flex-wrap gap-1 pb-2">
          <AppButton size="none" variant="plain" weight="none" v-for="preset in (['default','updates','security'] as const)" :key="preset" type="button" class="text-xs px-2 py-1 dd-bg-elevated dd-rounded" :data-preset="preset" @click="choosePreset(preset)">
            {{ preset === 'default' ? t('dashboardView.widgetPanel.resetToDefault') : preset === 'updates' ? t('dashboardView.widgets.statUpdates') : t('appShell.layout.nav.security') }}
          </AppButton>
        </div>
        <label
          v-for="widget in allWidgetMeta"
          :key="widget.id"
          class="flex items-center gap-2.5 px-2.5 py-1.5 dd-rounded cursor-pointer transition-colors hover:dd-bg-elevated">
          <input
            type="checkbox"
            :checked="isWidgetVisible(widget.id)"
            class="shrink-0 w-3.5 h-3.5 dd-rounded-sm cursor-pointer"
            @change="toggleWidgetVisibility(widget.id)" />
          <span class="flex-1 text-2xs-plus dd-text">{{ t(widget.labelKey) }}</span>
          <span class="shrink-0 flex items-center gap-0.5">
            <span
              v-for="size in widgetSizes(widget.id)"
              :key="size"
              class="px-1 py-0.5 dd-rounded text-4xs font-bold uppercase tracking-wider"
              :style="{ backgroundColor: sizeColor(size).bg, color: sizeColor(size).fg }">
              {{ size }}
            </span>
          </span>
        </label>

        <details class="px-2 py-1 text-xs">
          <summary class="cursor-pointer">{{ t('dashboardView.widgetPanel.reorder') }}</summary>
          <label v-for="(item,index) in visibleWidgets" :key="item.i" class="flex items-center justify-between py-1">
            {{ t(allWidgetMeta.find(widget=>widget.id===item.i)!.labelKey) }}
            <select class="dd-bg-elevated px-2 py-1 dd-rounded" :value="index" @change="moveTo(item.i,$event)">
              <option v-for="n in visibleWidgets.length" :key="n" :value="n-1">{{ n }}</option>
            </select>
          </label>
        </details>
        <AppButton size="none" variant="plain" weight="none" type="button" class="w-full py-2 text-xs hover:dd-bg-elevated" @click="compactLayout">{{ t('dashboardView.widgetPanel.compact') }}</AppButton>
      </div>
      <div class="flex shrink-0 gap-2 p-3">
        <AppButton size="none" variant="plain" weight="none" type="button" class="flex-1 py-2 text-xs dd-rounded dd-bg-elevated" @click="discardLayout">{{ t('common.cancel') }}</AppButton>
        <AppButton size="none" variant="plain" weight="none" type="button" class="flex-1 py-2 text-xs dd-rounded" style="background:var(--dd-primary);color:var(--dd-primary-fg)" @click="handleToggleEditMode">{{ t('common.save') }}</AppButton>
      </div>
    </aside>
    </div>
  </div>
</template>

<style>
.dd-dashboard-grid {
  align-items: stretch;
  padding-bottom: 16px;
}

.dd-dashboard-grid:not(.dd-grid-ready) .dd-grid-item,
.dd-grid-dragging {
  transition: none;
}

/* Grid item content fills its cell */
.dd-grid-item > div:not(.stat-card) {
  height: 100%;
  overflow: hidden;
}

.dd-grid-item .dashboard-widget {
  height: 100%;
  display: flex;
  flex-direction: column;
  container: widget / size;
}

/* Edit mode — dashed border + grab cursor, disable interactive content.
   Uses an inset pseudo-element instead of outline because CSS outlines
   are clipped by ancestor overflow-hidden on items at the grid edges. */
.dd-grid-edit {
  cursor: grab;
  position: relative;
}

.dd-grid-edit::before {
  content: '';
  position: absolute;
  inset: 0;
  border: 2px dashed var(--dd-border-strong);
  border-radius: var(--dd-radius);
  pointer-events: none;
  z-index: 1;
}

.dd-grid-edit:active {
  cursor: grabbing;
}

/* Block ALL clicks on card content in edit mode — only drag handles and resize work */
.dd-grid-edit > * {
  pointer-events: none;
}

/* Re-enable pointer events on drag handles so they can be grabbed */
.dd-grid-edit .drag-handle {
  pointer-events: auto;
}

/* Re-enable pointer events on resize handle */
.dd-grid-edit .dd-grid-resizer {
  pointer-events: auto;
}

/* Drag handle pill */
.dd-drag-handle {
  cursor: grab;
  color: var(--dd-neutral-badge);
  background: var(--dd-neutral-muted);
  border-radius: var(--dd-radius);
  padding: 2px 6px;
  touch-action: none;
  opacity: 0.8;
  transition: opacity 150ms ease, background-color 150ms ease, color 150ms ease;
}

.dd-grid-edit:hover .dd-drag-handle,
.dd-drag-handle:hover {
  opacity: 1;
  color: var(--dd-text);
  background: var(--dd-border-strong);
}

.dd-drag-handle:active {
  cursor: grabbing;
}

/* Resize handle pill — matches drag handle style */
.dd-grid-resizer {
  position: absolute;
  width: 20px;
  height: 20px;
  border: 0;
  opacity: 0;
  cursor: se-resize;
  background-color: var(--dd-neutral-muted);
  border-radius: var(--dd-radius);
  right: 6px;
  bottom: 6px;
  touch-action: none;
  transition: opacity 150ms ease, background-color 150ms ease;
}

.dd-grid-resizer::before {
  content: '';
  position: absolute;
  border-color: var(--dd-neutral);
  width: 7px;
  height: 7px;
  border-width: 0;
  border-right-width: 1.5px;
  border-bottom-width: 1.5px;
  inset: auto 4px 4px auto;
}

.dd-grid-edit .dd-grid-resizer {
  opacity: var(--dd-opacity-handle-idle);
}

/* Card hover darkens both handles */
.dd-grid-edit:hover .dd-grid-resizer {
  opacity: 1;
  background-color: var(--dd-border-strong);
}

.dd-grid-edit:hover .dd-grid-resizer::before {
  border-color: var(--dd-text);
}

/* Placeholder border during drag/resize */
.dd-grid-drop-target {
  border-radius: var(--dd-radius);
  border: 2px dashed var(--dd-success);
  background: color-mix(in srgb, var(--dd-success) 10%, transparent);
}
</style>
