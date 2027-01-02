<script setup lang="ts">
import { computed, onMounted, onScopeDispose, onUnmounted, provide, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import NetworkTopology from '../components/NetworkTopology.vue';
import ContainerFullPageDetail from '../components/containers/ContainerFullPageDetail.vue';
import ContainerGroupDialog from '../components/containers/ContainerGroupDialog.vue';
import ContainerSideDetail from '../components/containers/ContainerSideDetail.vue';
import ContainersListContent from '../components/containers/ContainersListContent.vue';
import { containersViewTemplateContextKey } from '../components/containers/containersViewTemplateContext';
import { useBreakpoints } from '../composables/useBreakpoints';
import { useColumnVisibility } from '../composables/useColumnVisibility';
import { useContainerFilters } from '../composables/useContainerFilters';
import {
  applyContainerSearch,
  type ContainerSearchFilters,
  readContainerSearch,
} from '../composables/useContainerSavedSearches';
import { useDependencyGraph } from '../composables/useDependencyGraph';
import { useDetailPanel, useDetailPanelStorage } from '../composables/useDetailPanel';
import { LOG_AUTO_FETCH_INTERVALS } from '../composables/useLogViewerBehavior';
import {
  type ReconcileContainerCandidate,
  useOperationDisplayHold,
} from '../composables/useOperationDisplayHold';
import { useToast } from '../composables/useToast';
import { useUpdateMode } from '../composables/useUpdateMode';
import { preferences } from '../preferences/store';
import { useOperationStore } from '../stores/operations';
import { usePreference } from '../preferences/usePreference';
import { useViewMode } from '../preferences/useViewMode';
import type { ContainerGroup } from '../services/container';
import { getAllContainers, getContainerGroups, refreshAllContainers } from '../services/container';
import { getSecurityRuntime } from '../services/server';
import type { Container, ContainerUpdateOperation } from '../types/container';
import { getContainerActionIdentityKey } from '../utils/container-action-key';
import { buildDependencyTrees } from '../utils/dependency-tree';
import { hasHardBlocker } from '../utils/update-eligibility';
import { mapApiContainers } from '../utils/container-mapper';
import {
  maturityColor,
  parseServer,
  registryColorBg,
  registryColorText,
  registryLabel,
  serverBadgeColor,
  updateKindColor,
} from '../utils/display';
import { errorMessage } from '../utils/error';
import { formatLabelFilter, parseLabelFilter } from '../utils/label-filter';
import { getTopologyIndicators } from '../utils/topology-indicators';
import { useContainerActions } from './containers/useContainerActions';
import { useFleetBulkActions } from './containers/useFleetBulkActions';
import { useContainerLogs } from './containers/useContainerLogs';
import { useContainerSecurity } from './containers/useContainerSecurity';
import { useContainerSsePatchPipeline } from './containers/useContainerSsePatchPipeline';

const UPDATE_KIND_SORT_ORDER: Readonly<Record<string, number>> = Object.freeze({
  major: 0,
  minor: 1,
  patch: 2,
  digest: 3,
});
const BOUNCER_SORT_ORDER: Readonly<Record<string, number>> = Object.freeze({
  blocked: 0,
  unsafe: 1,
  safe: 2,
});
const { t } = useI18n();

const loading = ref(true);
const error = ref<string | null>(null);

const containers = ref<Container[]>([]);
/** List or network map; the URL's ?view=network is the persisted copy. */
const networkView = ref(false);
const sharedNetworksOnly = ref(false);
const containerIdMap = ref<Record<string, string>>({});
const containerMetaMap = ref<Record<string, unknown>>({});
const { projectContainerDisplayState, reconcileHoldsAgainstContainers: reconcileHolds } =
  useOperationDisplayHold();
const operationStore = useOperationStore();

// The store lookup ignores the display hold, otherwise every held container
// would read as still active and a missed terminal would never release.
function reconcileHoldsAgainstContainers(candidates: readonly ReconcileContainerCandidate[]) {
  reconcileHolds(candidates, undefined, undefined, (candidate) =>
    operationStore.isContainerUpdateActive(candidate, { ignoreHold: true }),
  );
}
const { updateMode } = useUpdateMode();

function buildContainerLookupMaps(apiContainers: Record<string, unknown>[]) {
  const idMap: Record<string, string> = {};
  const metaMap: Record<string, unknown> = {};
  const aliasCounts = new Map<string, number>();

  for (const apiContainer of apiContainers) {
    const containerId = typeof apiContainer.id === 'string' ? apiContainer.id : '';
    if (!containerId) {
      continue;
    }
    const uiName =
      typeof apiContainer.displayName === 'string' && apiContainer.displayName.trim().length > 0
        ? apiContainer.displayName
        : typeof apiContainer.name === 'string'
          ? apiContainer.name
          : '';

    idMap[containerId] = containerId;
    metaMap[containerId] = apiContainer;

    if (!uiName) {
      continue;
    }
    aliasCounts.set(uiName, (aliasCounts.get(uiName) ?? 0) + 1);
  }

  for (const apiContainer of apiContainers) {
    const containerId = typeof apiContainer.id === 'string' ? apiContainer.id : '';
    if (!containerId) {
      continue;
    }
    const uiName =
      typeof apiContainer.displayName === 'string' && apiContainer.displayName.trim().length > 0
        ? apiContainer.displayName
        : typeof apiContainer.name === 'string'
          ? apiContainer.name
          : '';

    if (!uiName || aliasCounts.get(uiName) !== 1) {
      continue;
    }

    idMap[uiName] = containerId;
    metaMap[uiName] = apiContainer;
  }

  return { idMap, metaMap };
}

function updatePolicyMetadataFingerprint(apiContainers: Record<string, unknown>[]): string {
  return JSON.stringify(
    apiContainers.map((container) => ({
      id: container.id,
      name: container.name,
      displayName: container.displayName,
      updatePolicy: container.updatePolicy,
      updatePolicyDeclarative: container.updatePolicyDeclarative,
      updatePolicyOverrides: container.updatePolicyOverrides,
      updatePolicySources: container.updatePolicySources,
      groupPolicy: container.groupPolicy,
    })),
  );
}

let committedUpdatePolicyMetadataFingerprint = '';

/**
 * Produce a stable fingerprint string for a container list so that
 * loadContainers() can skip reassigning `containers.value` — and thereby
 * avoid re-running the full displayContainers → sortedContainers →
 * groupedContainers computed chain — when the incoming data is identical to
 * what is already stored.
 *
 * Only hashes fields that affect row rendering or the downstream computed
 * chain (identity, tag, status, update indicators, safety state). Deep
 * structures like `details` (ports/volumes/env) are intentionally
 * excluded — they do not change the grouped table render and would dominate
 * the cost of this walk on every reload. See #301.
 *
 * A field left out of the fingerprint is not harmless: when only that field
 * changes (a scan finishing or a label override landing while the SSE stream
 * was down), the reload is judged unchanged, `containers.value` is not
 * reassigned, and the row keeps stale data until something else touches it.
 * Anything a row renders or an action reads belongs here.
 */
function containerRowFingerprint(c: Container): string {
  return [
    c.id,
    c.name,
    c.image,
    c.currentTag,
    c.newTag ?? '',
    c.status,
    c.server ?? '',
    c.registry ?? '',
    JSON.stringify([
      c.agent,
      c.registryName,
      c.registryUrl,
      c.tagPrecision,
      c.imageTagSemver,
      c.isDigestPinned,
      c.labels,
      c.details?.networks,
      c.details?.gpuVendors,
      c.updateEligibility,
      c.securitySummary,
      c.securityScanLastFailureAt,
      c.updateSecuritySummary,
      c.securityDelta,
      c.icon,
      c.labelOwnedSources,
      c.triggerInclude,
      c.triggerExclude,
      c.newDigest,
      c.releaseNotes,
    ]),
    c.updateKind ?? '',
    c.updateDetectedAt ?? '',
    c.imageCreated ?? '',
    c.bouncer,
    c.updateBouncer ?? '',
    c.updatePolicyState ?? '',
    c.noUpdateReason ?? '',
    c.registryError ?? '',
    c.dependencyCount ?? 0,
    c.dependentCount ?? 0,
  ].join('|');
}

function containerListFingerprint(list: Container[]): string {
  const parts = new Array<string>(list.length);
  for (let i = 0; i < list.length; i += 1) {
    parts[i] = containerRowFingerprint(list[i]!);
  }
  return parts.join('\n');
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function getContainerServerNames(list: readonly Container[]): string[] {
  return [...new Set(list.map((container) => container.server))];
}

const serverNameOptions = ref<string[]>([]);
const serverNames = computed(() => serverNameOptions.value);

function refreshServerNames(list: readonly Container[] = containers.value) {
  const next = getContainerServerNames(list);
  if (!sameStringList(serverNameOptions.value, next)) {
    serverNameOptions.value = next;
  }
}

// UI-only fields that mapApiContainer does not produce. Preserve them across
// loadContainers() reassignments so an immediate post-update reload does not
// wipe the freshly-set failure reason banner.
function preserveTransientUiFields(prev: Container[], next: Container[]): Container[] {
  if (prev.length === 0) return next;
  const byId = new Map<string, Container>();
  const byName = new Map<string, Container>();
  for (const c of prev) {
    if (c.id) byId.set(c.id, c);
    if (c.name) byName.set(c.name, c);
  }
  for (const c of next) {
    const match = (c.id && byId.get(c.id)) || (c.name && byName.get(c.name));
    if (!match) continue;
    if (match.lastUpdateFailureReason !== undefined) {
      c.lastUpdateFailureReason = match.lastUpdateFailureReason;
    }
    if (match.lastUpdateFailureAt !== undefined) {
      c.lastUpdateFailureAt = match.lastUpdateFailureAt;
    }
  }
  return next;
}

async function loadContainers(throwOnFailure = false) {
  try {
    const requestStartedAt = Date.now();
    const apiContainers = await getAllContainers();
    operationStore.seedFromContainerList(apiContainers, requestStartedAt);
    const mappedRaw = mapApiContainers(apiContainers, t);
    const mapped = preserveTransientUiFields(containers.value, mappedRaw);
    const nextPolicyMetadataFingerprint = updatePolicyMetadataFingerprint(
      apiContainers as Record<string, unknown>[],
    );
    const policyMetadataChanged =
      nextPolicyMetadataFingerprint !== committedUpdatePolicyMetadataFingerprint;
    const listChanged =
      containers.value.length !== mapped.length ||
      containerListFingerprint(mapped) !== containerListFingerprint(containers.value);
    // Skip reactive assignment (and downstream chain re-eval) when incoming
    // data is bit-for-bit identical to the current list. Gate the lookup map
    // reassignment on the same guard so unchanged reloads don't churn
    // containerIdMap/containerMetaMap reactivity either.
    if (listChanged) {
      containers.value = mapped;
      refreshServerNames(mapped);
    }
    if (listChanged || policyMetadataChanged) {
      const { idMap, metaMap } = buildContainerLookupMaps(
        apiContainers as Record<string, unknown>[],
      );
      containerIdMap.value = idMap;
      containerMetaMap.value = metaMap;
    }
    committedUpdatePolicyMetadataFingerprint = nextPolicyMetadataFingerprint;
    reconcileHoldsAgainstContainers(containers.value);
    if (groupByStack.value) {
      await loadGroups();
    }
    // Fire-and-forget: the dependency graph is a distinct global resource from
    // the container list (#219, roadmap 6.1), and useDependencyGraph() keeps
    // its own error ref rather than surfacing into this view's error state.
    // Reloaded on every successful list load, not just on mount, so the
    // dependency rows and the child-before-parent guard never read edges from
    // before a recheck, an SSE refresh, a delete or a group update.
    void useDependencyGraph().loadDependencyGraph();
  } catch (e: unknown) {
    error.value = errorMessage(e, t('containersView.error.loadFailed'));
    if (throwOnFailure) throw e;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadContainers();
});

// Safety net only: if the SSE container-removed/added/updated stream hasn't
// reconciled the row within ~3s of a terminal event, run a single reload so
// the user is never stuck looking at stale data. The primary path is the
// SSE patches (applyContainerPatch); this is a belt-and-suspenders fallback,
// not the main mechanism.
let pendingReloadTimer: ReturnType<typeof setTimeout> | undefined;
function schedulePostTerminalReload() {
  if (pendingReloadTimer) clearTimeout(pendingReloadTimer);
  pendingReloadTimer = setTimeout(() => {
    pendingReloadTimer = undefined;
    void loadContainers();
  }, 3000);
}
onScopeDispose(() => {
  if (pendingReloadTimer) {
    clearTimeout(pendingReloadTimer);
    pendingReloadTimer = undefined;
  }
});

const rechecking = ref(false);

async function recheckAll() {
  rechecking.value = true;
  error.value = null;
  try {
    const { incomplete } = await refreshAllContainers();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await loadContainers();
    if (incomplete?.length) {
      useToast().warning(
        t('containersView.toast.recheckIncomplete', { watchers: incomplete.join(', ') }),
      );
    }
  } catch (e: unknown) {
    error.value = errorMessage(e, t('containersView.error.recheckFailed'));
  } finally {
    rechecking.value = false;
  }
}

const { isMobile, windowNarrow, windowWidth } = useBreakpoints();

const {
  selectedContainer,
  detailPanelOpen,
  activeDetailTab,
  panelSize,
  containerFullPage,
  detailTabs,
  selectContainer,
  openFullPage,
  closeFullPage,
  closePanel,
} = useDetailPanel();
const detailPanelStorage = useDetailPanelStorage();

const PANEL_WIDTH_PX = { sm: 420, md: 560, lg: 720 } as const;
const isCompact = computed(() => {
  if (!detailPanelOpen.value) return windowNarrow.value;
  const panelPx = PANEL_WIDTH_PX[panelSize.value];
  return windowWidth.value - panelPx < 1024;
});

function syncSelectedContainerReference() {
  if (!selectedContainer.value) {
    return;
  }
  const selectedId = selectedContainer.value.id;
  const selectedName = selectedContainer.value.name;
  const refreshed = containers.value.find(
    (container) =>
      (selectedId ? container.id === selectedId : false) ||
      (!selectedId && selectedName ? container.name === selectedName : false),
  );
  if (refreshed) {
    selectedContainer.value = refreshed;
    return;
  }
  closePanel();
}

// Watches both the containers ref itself (fires on the full-reload path's
// containers.value = mapped reassignment) and its length (fires on the SSE
// patch pipeline's in-place push/splice for added/removed rows, which never
// replaces the array reference so a reference-only watch misses them). Not
// { deep: true }: that would re-run this on every in-place field mutation
// applyContainerPatch makes to unaffected rows (see the comment above that
// function), which is exactly the per-row invalidation it's designed to avoid.
watch([() => containers.value, () => containers.value.length], () => {
  syncSelectedContainerReference();
});

const selectedContainerId = computed(() => selectedContainer.value?.id);
const sbomEnabled = ref(false);
let sbomStatusRequested = false;
watch(
  selectedContainerId,
  async (containerId) => {
    if (!containerId || sbomStatusRequested) {
      return;
    }
    sbomStatusRequested = true;
    try {
      const runtime = await getSecurityRuntime();
      sbomEnabled.value = runtime?.sbom?.enabled === true;
    } catch {
      sbomStatusRequested = false;
    }
  },
  { immediate: true },
);
const selectedContainerMeta = computed<Record<string, unknown> | undefined>(() => {
  if (!selectedContainer.value) {
    return undefined;
  }
  const meta =
    containerMetaMap.value[selectedContainer.value.id] ??
    containerMetaMap.value[selectedContainer.value.name];
  return meta && typeof meta === 'object' ? (meta as Record<string, unknown>) : undefined;
});

const {
  containerAutoFetchInterval,
  containerHandleLogScroll,
  containerLogRef,
  containerResumeAutoScroll,
  containerScrollBlocked,
  getContainerLogs,
} = useContainerLogs({
  activeDetailTab,
  containerIdMap,
  selectedContainer,
});

const {
  detailSbomError,
  detailSbomLoading,
  detailVulnerabilityError,
  detailVulnerabilityLoading,
  getVulnerabilityPackage,
  lifecycleHookTemplateVariables,
  loadDetailSbom,
  loadDetailSecurityData,
  normalizeSeverity,
  runtimeOriginLabel,
  runtimeOriginStyle,
  sbomComponentCount,
  sbomDocument,
  sbomGeneratedAt,
  selectedAutoRollbackConfig,
  selectedComposePaths,
  selectedImageMetadata,
  selectedLifecycleHooks,
  selectedRuntimeDriftWarnings,
  selectedRuntimeOrigins,
  selectedSbomFormat,
  severityStyle,
  vulnerabilityPreview,
  vulnerabilitySummary,
  vulnerabilityTotal,
} = useContainerSecurity({
  sbomEnabled,
  selectedContainerId,
  selectedContainerMeta,
});

const {
  actionInProgress,
  actionPending,
  backupsLoading,
  cancelUpdate,
  containerActionsDisabledReason,
  containerActionsEnabled,
  clearPolicySelected,
  clearMaturityPolicySelected,
  clearSkipsSelected,
  confirmClearPolicy,
  confirmBulkUpdate,
  confirmDelete,
  confirmDependencyGroupUpdate,
  confirmForceUpdate,
  confirmUpdate,
  confirmRollback,
  confirmRestart,
  confirmStop,
  containerPolicyTooltip,
  detailBackups,
  detailComposePreview,
  detailPreview,
  detailTriggers,
  detailUpdateOperations,
  executeAction,
  formatOperationPhase,
  formatOperationStatus,
  formatRollbackReason,
  formatTimestamp,
  getContainerListPolicyState,
  getOperationStatusStyle,
  getTriggerKey,
  isContainerUpdateInProgress,
  isContainerUpdateQueued,
  isContainerScanInProgress,
  isContainerRowLocked,
  policyError,
  policyInProgress,
  policyMessage,
  previewError,
  previewErrorAction,
  previewLoading,
  removeSkipDigestSelected,
  removeSkipTagSelected,
  revertPolicySelected,
  rollbackError,
  rollbackInProgress,
  rollbackMessage,
  rollbackToBackup,
  runAssociatedTrigger,
  recheckContainer,
  recheckingContainerId,
  runContainerPreview,
  scanContainer,
  selectedHasMaturityPolicy,
  selectedMaturityMinAgeDays,
  selectedMaturitySkipReleases,
  selectedMaturityReleaseFallbackDays,
  selectedMaturityMode,
  selectedPolicyGroupFields,
  selectedPolicyGroupName,
  selectedPolicyOverriddenFields,
  selectedPolicyOverrideFields,
  selectedSkipDigests,
  selectedSkipTags,
  selectedSnoozeUntil,
  selectedUpdatePolicy,
  setMaturityPolicySelected,
  skipCurrentForSelected,
  skipUpdate,
  skippedUpdates,
  snoozeDateInput,
  maturityModeInput,
  maturityMinAgeDaysInput,
  maturitySkipReleasesInput,
  maturityReleaseFallbackDaysInput,
  snoozeSelected,
  snoozeSelectedUntilDate,
  startContainer,
  triggerError,
  triggerMessage,
  triggerRunInProgress,
  triggersLoading,
  unassociatedTriggers,
  notificationSkips,
  unsnoozeSelected,
  updateAllInGroup,
  updateContainer,
  updateOperationsError,
  updateOperationsLoading,
} = useContainerActions({
  activeDetailTab,
  closeFullPage,
  closePanel,
  containerIdMap,
  containerMetaMap,
  containers,
  error,
  loadContainers,
  selectedContainer,
  selectedContainerId,
  updateMode,
});

const containerViewMode = useViewMode('containers');
// Set by the DataTable's measured-width reflow (< 640px); hides the table/cards toggle and
// keeps the sort control in the toolbar when the width forces cards.
const containerCardReflowForced = ref(false);

const tableActionStyle = usePreference(
  () => preferences.containers.tableActions,
  (value) => {
    preferences.containers.tableActions = value;
  },
);

const searchState = useContainerFilters(containers);
const {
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
} = searchState;
const route = useRoute();
const router = useRouter();

const filterContainerIds = ref<Set<string>>(new Set());

function parseContainerIdsQuery(queryValue: unknown): Set<string> {
  const raw = Array.isArray(queryValue) ? queryValue[0] : queryValue;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}

watch(
  () => route.query.containerIds,
  (queryValue) => {
    filterContainerIds.value = parseContainerIdsQuery(queryValue);
  },
  { immediate: true },
);

function clearContainerIdsFilter() {
  filterContainerIds.value = new Set();
  const { containerIds: _omit, ...rest } = route.query as Record<string, unknown>;
  void router.replace({ query: rest as Record<string, string> });
}

const VALID_FILTER_KIND_VALUES = [
  'all',
  'a\u006Ey',
  'version',
  'major',
  'minor',
  'patch',
  'digest',
  'blocked',
] as const;
type FilterKindQueryValue = (typeof VALID_FILTER_KIND_VALUES)[number];
const VALID_FILTER_KINDS: ReadonlySet<FilterKindQueryValue> = new Set(VALID_FILTER_KIND_VALUES);
const DEFAULT_FILTER_VALUE = 'all';
const QUERY_SYNC_KEYS = new Set([
  'view',
  'sharedNetworks',
  'q',
  'filterKind',
  'filterStatus',
  'filterRegistry',
  'filterBouncer',
  'filterServer',
  'filterStack',
  'filterNetwork',
  'filterNetworkScope',
  'filterLabel',
  'groupByStack',
  'group-by-label',
  'sort',
] as const);
const VALID_CONTAINER_SORT_KEYS = [
  'name',
  'image',
  'status',
  'server',
  'registry',
  'bouncer',
  'kind',
  'version',
  'softwareVersion',
  'imageAge',
] as const;
type ContainerSortKey = (typeof VALID_CONTAINER_SORT_KEYS)[number];
const DEFAULT_CONTAINER_SORT_KEY: ContainerSortKey = 'name';
const DEFAULT_CONTAINER_SORT_ASC = true;
const VALID_CONTAINER_SORT_KEYS_SET = new Set<string>(VALID_CONTAINER_SORT_KEYS);
let pendingFilterQuery: Record<string, string> | undefined;

function isFilterKindQueryValue(value: string): value is FilterKindQueryValue {
  return VALID_FILTER_KINDS.has(value as FilterKindQueryValue);
}

function firstQueryValue(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw : undefined;
}

function isContainerSortKey(value: string): value is ContainerSortKey {
  return VALID_CONTAINER_SORT_KEYS_SET.has(value);
}

function parseSortFromQuery(queryValue: unknown):
  | {
      key: ContainerSortKey;
      asc: boolean;
    }
  | undefined {
  const raw = firstQueryValue(queryValue);
  if (!raw) {
    return undefined;
  }
  if (raw === 'oldest-first') {
    return { key: 'imageAge', asc: true };
  }
  if (raw === 'newest-first') {
    return { key: 'imageAge', asc: false };
  }
  if (raw.endsWith('-desc')) {
    const key = raw.slice(0, -5);
    if (isContainerSortKey(key)) {
      return { key, asc: false };
    }
    return undefined;
  }
  if (isContainerSortKey(raw)) {
    return { key: raw, asc: true };
  }
  return undefined;
}

function encodeSortQueryValue(key: string, asc: boolean): string | undefined {
  if (!isContainerSortKey(key)) {
    return undefined;
  }
  if (key === DEFAULT_CONTAINER_SORT_KEY && asc === DEFAULT_CONTAINER_SORT_ASC) {
    return undefined;
  }
  if (key === 'imageAge') {
    return asc ? 'oldest-first' : 'newest-first';
  }
  return asc ? key : `${key}-desc`;
}

// `?filterKind=patch,minor` — a comma-separated list; a lone value (the old
// single-select form, `?filterKind=any`) is a one-element list.
function parseFilterKindsQuery(raw: string): string[] {
  const kinds = raw
    .split(',')
    .map((kind) => kind.trim())
    .filter((kind) => kind !== 'all' && isFilterKindQueryValue(kind));
  return [...new Set(kinds)];
}

function applyFilterKindFromQuery(queryValue: unknown) {
  const raw = firstQueryValue(queryValue);
  if (raw === undefined) {
    return;
  }
  const kinds = parseFilterKindsQuery(raw);
  const current = filterKinds.value;
  if (kinds.length !== current.length || kinds.some((kind, index) => kind !== current[index])) {
    filterKinds.value = kinds;
  }
}

function applyFilterSearchFromQuery(
  queryValue: unknown,
  options?: { clearDropdownFilters?: boolean },
) {
  const raw = firstQueryValue(queryValue);
  filterSearch.value = typeof raw === 'string' ? raw : '';
  if (!options?.clearDropdownFilters) {
    return;
  }
  // When navigating with a search query (e.g. from Ctrl+K), clear persisted
  // dropdown filters so the target container is always visible.
  if (filterSearch.value) {
    fleet.clearFilters();
    filterStatus.value = DEFAULT_FILTER_VALUE;
    filterRegistry.value = DEFAULT_FILTER_VALUE;
    filterBouncer.value = DEFAULT_FILTER_VALUE;
    filterServer.value = DEFAULT_FILTER_VALUE;
    filterStack.value = '';
    setNetworkFilter('');
    filterKinds.value = [];
  }
}

function applyNetworkFilterFromQuery(nameValue: unknown, scopeValue: unknown) {
  const name = firstQueryValue(nameValue);
  if (name !== undefined) setNetworkFilter(name, firstQueryValue(scopeValue));
}

function applyLabelFilterFromQuery(queryValue: unknown) {
  const raw = firstQueryValue(queryValue);
  if (raw === undefined) {
    return;
  }
  const filter = parseLabelFilter(raw);
  fleet.labelMatch.value = filter.match;
  fleet.labelValue.value = filter.value;
  fleet.labelKey.value = filter.key;
}

function applyOptionalFilterValueFromQuery(
  queryValue: unknown,
  setter: (value: string) => void,
  fallback: string,
) {
  const raw = firstQueryValue(queryValue);
  if (raw === undefined) {
    return;
  }
  setter(raw || fallback);
}

function applySortFromQuery(queryValue: unknown) {
  const sort = parseSortFromQuery(queryValue);
  if (!sort) {
    return;
  }
  containerSortKey.value = sort.key;
  containerSortAsc.value = sort.asc;
}

const containerSortKey = usePreference(
  () => preferences.containers.sort.key,
  (value) => {
    preferences.containers.sort.key = value;
  },
);
const containerSortAsc = usePreference(
  () => preferences.containers.sort.asc,
  (value) => {
    preferences.containers.sort.asc = value;
  },
);
// Stack, dependency and fleet grouping are alternative layouts of the same
// list, so turning one on turns the others off.
const groupByStack = usePreference(
  () => preferences.containers.groupByStack,
  (value) => {
    preferences.containers.groupByStack = value;
    if (value) {
      preferences.containers.groupByDependency = false;
    }
  },
);
const groupByDependency = usePreference(
  () => preferences.containers.groupByDependency,
  (value) => {
    preferences.containers.groupByDependency = value;
    if (value) {
      preferences.containers.groupByStack = false;
    }
  },
);

watch(
  fleet.groupBy,
  (value) => {
    if (value !== 'none') {
      groupByStack.value = false;
      groupByDependency.value = false;
    }
  },
  { immediate: true },
);
watch(groupByStack, (value) => {
  if (value) fleet.groupBy.value = 'none';
});
watch(groupByDependency, (value) => {
  if (value) fleet.groupBy.value = 'none';
});
watch(fleet.groupLabel, (value, previous) => {
  if (!value && previous && fleet.groupBy.value === 'label') fleet.groupBy.value = 'none';
});

function applyGroupByStackFromQuery(queryValue: unknown) {
  const raw = firstQueryValue(queryValue);
  if (raw === undefined) {
    return;
  }
  groupByStack.value = raw === 'true' || raw === '1';
}

let hadGroupLabelQuery = false;
function applyGroupLabelFromQuery(queryValue: unknown, stackQueryValue: unknown) {
  const previouslyPresent = hadGroupLabelQuery;
  hadGroupLabelQuery = Object.hasOwn(route.query, 'group-by-label');
  if (pendingFilterQuery || (!hadGroupLabelQuery && !previouslyPresent)) return;
  const stack = firstQueryValue(stackQueryValue);
  if (stack === 'true' || stack === '1') return;
  const label = firstQueryValue(queryValue) ?? '';
  fleet.groupLabel.value = label;
  if (label) {
    groupByStack.value = false;
    fleet.groupBy.value = 'label';
  } else if (fleet.groupBy.value === 'label') {
    fleet.groupBy.value = 'none';
  }
}

watch(
  () => [
    route.query.view,
    route.query.sharedNetworks,
    route.query.q,
    route.query.filterKind,
    route.query.filterStatus,
    route.query.filterRegistry,
    route.query.filterBouncer,
    route.query.filterServer,
    route.query.filterStack,
    route.query.filterNetwork,
    route.query.filterNetworkScope,
    route.query.filterLabel,
    route.query.groupByStack,
    route.query['group-by-label'],
    route.query.sort,
  ],
  (
    [
      queryView,
      querySharedNetworks,
      querySearch,
      queryFilterKind,
      queryFilterStatus,
      queryFilterRegistry,
      queryFilterBouncer,
      queryFilterServer,
      queryFilterStack,
      queryFilterNetwork,
      queryFilterNetworkScope,
      queryFilterLabel,
      queryGroupByStack,
      queryGroupLabel,
      querySort,
    ],
    previous,
  ) => {
    const showNetwork = firstQueryValue(queryView) === 'network';
    const viewChanged = showNetwork !== networkView.value;
    networkView.value = showNetwork;
    // Only the network view carries the toggle, so the list view's URL leaves it alone.
    if (showNetwork) {
      sharedNetworksOnly.value = firstQueryValue(querySharedNetworks) === 'true';
    }
    // Moving between the views with the same search is not a new search.
    const sameSearch = viewChanged && (firstQueryValue(querySearch) ?? '') === filterSearch.value;
    applyFilterSearchFromQuery(querySearch, {
      clearDropdownFilters: !pendingFilterQuery && !sameSearch,
    });
    applyFilterKindFromQuery(queryFilterKind);
    applyOptionalFilterValueFromQuery(
      queryFilterStatus,
      (value) => {
        filterStatus.value = value;
      },
      DEFAULT_FILTER_VALUE,
    );
    applyOptionalFilterValueFromQuery(
      queryFilterRegistry,
      (value) => {
        filterRegistry.value = value;
      },
      DEFAULT_FILTER_VALUE,
    );
    applyOptionalFilterValueFromQuery(
      queryFilterBouncer,
      (value) => {
        filterBouncer.value = value;
      },
      DEFAULT_FILTER_VALUE,
    );
    applyOptionalFilterValueFromQuery(
      queryFilterServer,
      (value) => {
        filterServer.value = value;
      },
      DEFAULT_FILTER_VALUE,
    );
    applyOptionalFilterValueFromQuery(
      queryFilterStack,
      (value) => {
        filterStack.value = value;
      },
      '',
    );
    applyNetworkFilterFromQuery(queryFilterNetwork, queryFilterNetworkScope);
    applyLabelFilterFromQuery(queryFilterLabel);
    applyGroupByStackFromQuery(queryGroupByStack);
    applyGroupLabelFromQuery(queryGroupLabel, queryGroupByStack);
    applySortFromQuery(querySort);
    // Back and forward restore an older URL; write the filters that still apply into it.
    if (previous && viewChanged && !pendingFilterQuery) {
      void syncRouteQueryFromState();
    }
  },
  { immediate: true },
);

function normalizeQueryRecord(query: Record<string, unknown>): Record<string, string> {
  // Route query keys originate from the URL and are therefore untrusted. Accumulate
  // them in a Map (rather than writing `record[key] = value` on a plain object) so no
  // dynamically-named property write can ever reach the object literal's prototype
  // chain, then materialize the result in one shot via Object.fromEntries.
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(query)) {
    const normalizedValue = firstQueryValue(value);
    if (normalizedValue !== undefined) {
      normalized.set(key, normalizedValue);
    }
  }
  return Object.fromEntries(normalized);
}

function buildSyncedRouteQuery(): Record<string, string> {
  const nextQuery = normalizeQueryRecord(route.query as Record<string, unknown>);
  for (const key of QUERY_SYNC_KEYS) {
    delete nextQuery[key];
  }
  if (filterContainerIds.value.size === 0) {
    delete nextQuery.containerIds;
  }

  if (networkView.value) {
    nextQuery.view = 'network';
    if (sharedNetworksOnly.value) {
      nextQuery.sharedNetworks = 'true';
    }
  }
  if (filterStack.value) {
    nextQuery.filterStack = filterStack.value;
  }
  if (filterNetwork.value) {
    nextQuery.filterNetwork = filterNetwork.value;
    if (filterNetworkScope.value) {
      nextQuery.filterNetworkScope = filterNetworkScope.value;
    }
  }
  const labelQuery = formatLabelFilter(
    fleet.labelKey.value,
    fleet.labelMatch.value,
    fleet.labelValue.value,
  );
  if (labelQuery) {
    nextQuery.filterLabel = labelQuery;
  }

  if (filterSearch.value) {
    nextQuery.q = filterSearch.value;
  }
  if (filterKinds.value.length > 0) {
    nextQuery.filterKind = filterKinds.value.join(',');
  }
  if (filterStatus.value !== DEFAULT_FILTER_VALUE) {
    nextQuery.filterStatus = filterStatus.value;
  }
  if (filterRegistry.value !== DEFAULT_FILTER_VALUE) {
    nextQuery.filterRegistry = filterRegistry.value;
  }
  if (filterBouncer.value !== DEFAULT_FILTER_VALUE) {
    nextQuery.filterBouncer = filterBouncer.value;
  }
  if (filterServer.value !== DEFAULT_FILTER_VALUE) {
    nextQuery.filterServer = filterServer.value;
  }
  if (groupByStack.value) {
    nextQuery.groupByStack = 'true';
  } else if (fleet.groupBy.value === 'label' && fleet.groupLabel.value) {
    nextQuery['group-by-label'] = fleet.groupLabel.value;
  }
  const sortQuery = encodeSortQueryValue(containerSortKey.value, containerSortAsc.value);
  if (sortQuery) {
    nextQuery.sort = sortQuery;
  }
  return nextQuery;
}

function areQueriesEqual(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every((key) => left[key] === right[key]);
}

function readSavedSearch() {
  return readContainerSearch(searchState);
}

function applySavedSearch(filters: ContainerSearchFilters) {
  filterContainerIds.value = new Set();
  applyContainerSearch(searchState, filters);
  void syncRouteQueryFromState();
}

async function syncRouteQueryFromState() {
  const currentQuery = normalizeQueryRecord(route.query as Record<string, unknown>);
  const nextQuery = buildSyncedRouteQuery();
  // A quick edit can return to the current URL while the previous replacement
  // is still in a navigation guard. Supersede that pending filter too.
  if (areQueriesEqual(pendingFilterQuery ?? currentQuery, nextQuery)) {
    return;
  }
  pendingFilterQuery = nextQuery;
  try {
    await router.replace({ query: nextQuery });
  } finally {
    if (pendingFilterQuery === nextQuery) pendingFilterQuery = undefined;
  }
}

watch(
  [
    filterSearch,
    filterKinds,
    filterStatus,
    filterRegistry,
    filterBouncer,
    filterServer,
    sharedNetworksOnly,
    filterStack,
    filterNetwork,
    filterNetworkScope,
    fleet.labelKey,
    fleet.labelMatch,
    fleet.labelValue,
    groupByStack,
    fleet.groupBy,
    fleet.groupLabel,
    containerSortKey,
    containerSortAsc,
  ],
  () => {
    void syncRouteQueryFromState();
  },
);

// A view switch gets its own history entry, so back returns to the other view.
async function setNetworkView(next: boolean) {
  if (next === networkView.value) {
    return;
  }
  networkView.value = next;
  const nextQuery = buildSyncedRouteQuery();
  pendingFilterQuery = nextQuery;
  try {
    await router.push({ query: nextQuery });
  } finally {
    if (pendingFilterQuery === nextQuery) pendingFilterQuery = undefined;
  }
}

function toggleContainerSort(key: string) {
  if (containerSortKey.value === key) {
    containerSortAsc.value = !containerSortAsc.value;
  } else {
    containerSortKey.value = key;
    containerSortAsc.value = true;
  }
}

// displayContainers runs projection BEFORE sort so sort-affecting fields (status, updateKind,
// newTag) reflect the held snapshot during a docker recreate window, preventing position shifts.
// When containerIds is set (deep-link e.g. from Security's "View in Containers") it's a directed
// lookup, so it bypasses filter state — otherwise Hide Pinned / kind / server filters could hide
// the exact container the link targets (#299).
const liveActionContainers = computed(() => {
  const ids = filterContainerIds.value;
  const sourceContainers =
    ids.size > 0
      ? containers.value.filter((container) => ids.has(container.id))
      : filteredContainers.value;
  return sourceContainers.map((container) =>
    skippedUpdates.value.has(container.id) || skippedUpdates.value.has(container.name)
      ? {
          ...container,
          newTag: undefined,
          releaseLink: undefined,
          updateKind: undefined,
        }
      : container,
  );
});

const displayContainers = computed<Array<Container & { _pending?: true }>>(() => {
  const live = liveActionContainers.value;
  const liveIdentityKeys = new Set(
    live.map((container) => getContainerActionIdentityKey(container)).filter(Boolean),
  );
  const ghosts = [...actionPending.value.values()]
    .filter((snapshot) => !liveIdentityKeys.has(getContainerActionIdentityKey(snapshot)))
    .map((snapshot) => ({ ...snapshot, _pending: true as const }));
  return [...live, ...ghosts].map(projectContainerDisplayState);
});

const fleetBulk = useFleetBulkActions({
  containers,
  scope: liveActionContainers,
  containerActionsEnabled,
  busy: computed(
    () => loading.value || actionInProgress.value.size > 0 || Boolean(policyInProgress.value),
  ),
  updateMode,
  isContainerRowLocked,
  isContainerUpdateInProgress,
  isContainerUpdateQueued,
  groupKeyForContainer: getEffectiveContainerGroup,
  confirmBulkUpdate,
  loadContainers,
  t,
});

const viewOptions = [
  { id: 'show-list', icon: 'list', labelKey: 'networkTopology.listView', network: false },
  { id: 'show-network', icon: 'topology', labelKey: 'networkTopology.networkView', network: true },
] as const;

const filterSignature = computed(() =>
  JSON.stringify([
    filterSearch.value,
    filterStatus.value,
    filterRegistry.value,
    filterBouncer.value,
    filterServer.value,
    filterKinds.value,
    filterHidePinned.value,
    filterStack.value,
    filterNetwork.value,
    filterNetworkScope.value,
    fleet.labelKey.value,
    fleet.labelMatch.value,
    fleet.labelValue.value,
    fleet.agent.value,
    fleet.registry.value,
    fleet.tagType.value,
    [...filterContainerIds.value],
  ]),
);

const networkViewPolicy = {
  state: getContainerListPolicyState,
  tooltip: containerPolicyTooltip,
};
const networkViewIndicators = (container: Container) =>
  getTopologyIndicators(container, networkViewPolicy, t);

function clearNetworkViewFilters() {
  clearFilters();
  if (filterContainerIds.value.size > 0) {
    clearContainerIdsFilter();
  }
}

const sortedContainers = computed(() => {
  const list = [...displayContainers.value];
  const key = containerSortKey.value;
  const dir = containerSortAsc.value ? 1 : -1;
  return list.sort((left, right) => {
    let leftValue: string | number;
    let rightValue: string | number;
    if (key === 'name') {
      leftValue = left.name.toLowerCase();
      rightValue = right.name.toLowerCase();
    } else if (key === 'image') {
      leftValue = left.image.toLowerCase();
      rightValue = right.image.toLowerCase();
    } else if (key === 'status') {
      leftValue = left.status;
      rightValue = right.status;
    } else if (key === 'server') {
      leftValue = left.server;
      rightValue = right.server;
    } else if (key === 'registry') {
      leftValue = left.registry;
      rightValue = right.registry;
    } else if (key === 'bouncer') {
      leftValue = BOUNCER_SORT_ORDER[left.bouncer] ?? 9;
      rightValue = BOUNCER_SORT_ORDER[right.bouncer] ?? 9;
    } else if (key === 'kind') {
      leftValue = UPDATE_KIND_SORT_ORDER[left.updateKind ?? ''] ?? 9;
      rightValue = UPDATE_KIND_SORT_ORDER[right.updateKind ?? ''] ?? 9;
    } else if (key === 'version') {
      leftValue = left.currentTag;
      rightValue = right.currentTag;
    } else if (key === 'softwareVersion') {
      leftValue = left.softwareVersion ?? left.currentTag;
      rightValue = right.softwareVersion ?? right.currentTag;
    } else if (key === 'imageAge') {
      const leftMs = left.imageCreated ? new Date(left.imageCreated).getTime() : 0;
      const rightMs = right.imageCreated ? new Date(right.imageCreated).getTime() : 0;
      return leftMs < rightMs ? -dir : leftMs > rightMs ? dir : 0;
    } else {
      return 0;
    }
    return leftValue < rightValue ? -dir : leftValue > rightValue ? dir : 0;
  });
});

const groupMembershipMap = ref<Record<string, string>>({});
const groupAssignedSizeMap = ref<Record<string, number>>({});
const collapsedGroups = ref(new Set<string>());
const containerGroupDialog = ref<Container | null>(null);

function getContainerManualGroup(container: Container): string | undefined {
  const identityKey = getContainerActionIdentityKey(container);
  return identityKey ? preferences.containers.manualGroups[identityKey] : undefined;
}

function getDetectedContainerGroup(container: Container): string | undefined {
  return groupMembershipMap.value[container.id] ?? groupMembershipMap.value[container.name];
}

function getEffectiveContainerGroup(container: Container): string | undefined {
  return getContainerManualGroup(container) ?? getDetectedContainerGroup(container);
}

function setContainerManualGroup(container: Container, groupName: string) {
  const identityKey = getContainerActionIdentityKey(container);
  const normalizedGroupName = groupName.trim();
  if (!identityKey || !normalizedGroupName) {
    return;
  }
  preferences.containers.manualGroups = {
    ...preferences.containers.manualGroups,
    [identityKey]: normalizedGroupName,
  };
}

function clearContainerManualGroup(container: Container) {
  const identityKey = getContainerActionIdentityKey(container);
  if (!identityKey || !(identityKey in preferences.containers.manualGroups)) {
    return;
  }
  const next = { ...preferences.containers.manualGroups };
  delete next[identityKey];
  preferences.containers.manualGroups = next;
}

const containerGroupDialogInitialGroup = computed(() =>
  containerGroupDialog.value ? (getEffectiveContainerGroup(containerGroupDialog.value) ?? '') : '',
);
const containerGroupDialogHasManualOverride = computed(() =>
  containerGroupDialog.value
    ? getContainerManualGroup(containerGroupDialog.value) !== undefined
    : false,
);
const containerGroupSuggestions = computed(() =>
  [
    ...new Set([
      ...Object.values(groupMembershipMap.value),
      ...Object.values(preferences.containers.manualGroups),
    ]),
  ].sort((left, right) => left.localeCompare(right)),
);

function openContainerGroupDialog(container: Container) {
  containerGroupDialog.value = container;
}

function closeContainerGroupDialog() {
  containerGroupDialog.value = null;
}

function saveContainerGroupDialog(groupName: string) {
  if (!containerGroupDialog.value) {
    return;
  }
  setContainerManualGroup(containerGroupDialog.value, groupName);
  groupByStack.value = true;
  closeContainerGroupDialog();
}

function clearContainerGroupDialog() {
  if (!containerGroupDialog.value) {
    return;
  }
  clearContainerManualGroup(containerGroupDialog.value);
  closeContainerGroupDialog();
}

watch(
  () => groupByStack.value,
  (value) => {
    if (value && Object.keys(groupMembershipMap.value).length === 0) {
      void loadGroups();
    }
  },
);

function toggleGroupCollapse(key: string) {
  const next = new Set(collapsedGroups.value);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  collapsedGroups.value = next;
}

function expandAllGroups() {
  collapsedGroups.value = new Set();
}

function collapseAllGroups() {
  collapsedGroups.value = new Set(
    renderGroups.value.map((group) => group.key).filter((key) => key !== '__flat__'),
  );
}

const allGroupsCollapsed = computed(() => {
  const collapsibleKeys = renderGroups.value
    .map((group) => group.key)
    .filter((key) => key !== '__flat__');
  if (collapsibleKeys.length === 0) {
    return false;
  }
  return collapsibleKeys.every((key) => collapsedGroups.value.has(key));
});

async function loadGroups() {
  try {
    const groups: ContainerGroup[] = await getContainerGroups();
    const map: Record<string, string> = {};
    const sizeMap: Record<string, number> = {};
    for (const group of groups) {
      if (!group.name) {
        continue;
      }
      sizeMap[group.name] = group.containers.length;
      for (const container of group.containers) {
        // Index under id, name, AND displayName so a container recreated by an
        // update (which gets a new container ID) still resolves to the same
        // stack via its stable name. Without this, mid-update the whole stack
        // collapses into the ungrouped bucket.
        if (typeof container.id === 'string' && container.id) {
          map[container.id] = group.name;
        }
        if (typeof container.name === 'string' && container.name) {
          map[container.name] = group.name;
        }
        if (typeof container.displayName === 'string' && container.displayName) {
          map[container.displayName] = group.name;
        }
      }
    }
    preserveTransientUpdateGroupMembership(map);
    groupMembershipMap.value = map;
    groupAssignedSizeMap.value = sizeMap;
  } catch {
    const map: Record<string, string> = {};
    preserveTransientUpdateGroupMembership(map);
    groupMembershipMap.value = map;
    groupAssignedSizeMap.value = {};
  }
}

function getGroupMembershipKey(container: Pick<Container, 'id' | 'name'>): string | undefined {
  return groupMembershipMap.value[container.id] ?? groupMembershipMap.value[container.name];
}

function isTransientUpdateGroupMember(container: Container): boolean {
  return operationStore.isContainerUpdateActive(container);
}

function preserveTransientUpdateGroupMembership(map: Record<string, string>) {
  for (const container of containers.value) {
    if (!isTransientUpdateGroupMember(container)) {
      continue;
    }
    const previousGroup = getGroupMembershipKey(container);
    if (!previousGroup) {
      continue;
    }
    if (container.id && !map[container.id]) {
      map[container.id] = previousGroup;
    }
    if (container.name && !map[container.name]) {
      map[container.name] = previousGroup;
    }
  }
  for (const container of actionPending.value.values()) {
    const previousGroup = getGroupMembershipKey(container);
    if (!previousGroup) {
      continue;
    }
    if (container.id && !map[container.id]) {
      map[container.id] = previousGroup;
    }
    if (container.name && !map[container.name]) {
      map[container.name] = previousGroup;
    }
  }
}

interface RenderGroup {
  key: string;
  name: string | null;
  containers: typeof displayContainers.value;
  containerCount: number;
  updatesAvailable: number;
  updatableCount: number;
  dependencyRootId?: string;
  dependencyDepths?: Record<string, number>;
}

const groupedContainers = computed<RenderGroup[]>(() => {
  const map = groupMembershipMap.value;
  const buckets: Record<string, typeof displayContainers.value> = {};
  for (const container of sortedContainers.value) {
    const groupName =
      getContainerManualGroup(container) ?? map[container.id] ?? map[container.name] ?? null;
    const key = groupName ?? '__ungrouped__';
    if (!buckets[key]) {
      buckets[key] = [];
    }
    buckets[key].push(container);
  }
  // Flatten single-container stacks into the ungrouped bucket so they render
  // without a collapsible group header (GitHub Discussion #179). Flattening is
  // gated on the groups API's assigned member count so a multi-container stack
  // mid-update (transiently showing only 1 live container) is not dissolved into
  // ungrouped — if the assigned size is >1 or unknown, the group header is kept
  // (GitHub Discussion #371).
  for (const key of Object.keys(buckets)) {
    if (
      key !== '__ungrouped__' &&
      buckets[key].length === 1 &&
      groupAssignedSizeMap.value[key] === 1 &&
      !buckets[key].some((container) => getContainerManualGroup(container) === key)
    ) {
      if (!buckets.__ungrouped__) {
        buckets.__ungrouped__ = [];
      }
      buckets.__ungrouped__.push(...buckets[key]);
      delete buckets[key];
    }
  }
  const named: RenderGroup[] = [];
  let ungrouped: RenderGroup | null = null;
  for (const [key, groupContainers] of Object.entries(buckets)) {
    const group: RenderGroup = {
      key,
      name: key === '__ungrouped__' ? null : key,
      containers: groupContainers,
      containerCount: groupContainers.length,
      updatesAvailable: groupContainers.filter((container) => container.newTag).length,
      // updatableCount excludes any hard-eligibility-blocked container so the Update-all
      // button doesn't enqueue agent-mismatched / no-trigger / rollback / security-blocked
      // rows that the API would only reject one-by-one. Soft blockers stay updatable
      // (manual bypass via the per-row Update button + confirm modal).
      updatableCount: groupContainers.filter(
        (container) => container.newTag && !hasHardBlocker(container.updateEligibility),
      ).length,
    };
    if (key === '__ungrouped__') {
      ungrouped = group;
    } else {
      named.push(group);
    }
  }
  named.sort((left, right) => left.key.localeCompare(right.key));
  if (ungrouped) {
    named.push(ungrouped);
  }
  return named;
});

function summarizeContainers(containers: typeof displayContainers.value) {
  return {
    containers,
    containerCount: containers.length,
    updatesAvailable: containers.filter((container) => container.newTag).length,
    updatableCount: containers.filter(
      (container) => container.newTag && !hasHardBlocker(container.updateEligibility),
    ).length,
  };
}

type DisplayContainer = (typeof displayContainers.value)[number];
const { adjacency: dependencyAdjacency } = useDependencyGraph();

// One group per dependency tree, parents listed before their dependents, then
// everything with no dependency edges in an unnamed group at the end (the same
// shape the stack view uses for ungrouped containers).
const dependencyContainers = computed<RenderGroup[]>(() => {
  const byId = new Map(sortedContainers.value.map((container) => [container.id, container]));
  const trees = buildDependencyTrees(
    dependencyAdjacency.value,
    sortedContainers.value.map((container) => container.id),
  );
  const groups: RenderGroup[] = trees.components.map((component) => {
    const containers = component.entries.map((entry) => byId.get(entry.id) as DisplayContainer);
    const rootNames = component.rootIds.map((id) => (byId.get(id) as DisplayContainer).name);
    return {
      // Key on the smallest member id so re-sorting or filtering never re-keys the group
      // (and so never resets its collapsed state).
      key: `dependency:${component.entries.map((entry) => entry.id).sort()[0]}`,
      name: rootNames.join(', '),
      ...summarizeContainers(containers),
      dependencyRootId: component.rootIds[0],
      dependencyDepths: Object.fromEntries(
        component.entries.map((entry) => [entry.id, entry.depth]),
      ),
    };
  });
  if (trees.ungroupedIds.length > 0) {
    groups.push({
      key: '__ungrouped__',
      name: null,
      ...summarizeContainers(trees.ungroupedIds.map((id) => byId.get(id) as DisplayContainer)),
    });
  }
  return groups;
});

const renderGroups = computed<RenderGroup[]>(() => {
  if (fleet.groupBy.value !== 'none') return fleet.group(sortedContainers.value, t);
  if (groupByDependency.value) {
    return dependencyContainers.value;
  }
  if (!groupByStack.value) {
    return [
      {
        key: '__flat__',
        name: null,
        containers: sortedContainers.value,
        containerCount: sortedContainers.value.length,
        updatesAvailable: sortedContainers.value.filter((container) => container.newTag).length,
        updatableCount: sortedContainers.value.filter(
          (container) => container.newTag && !hasHardBlocker(container.updateEligibility),
        ).length,
      },
    ];
  }
  return groupedContainers.value;
});

// Real measurement from DataViewLayout's ResizeObserver (see @content-width below) — the source
// of truth for how much horizontal room the table actually has. `measuredContentWidth` starts at
// 0 (nothing measured yet, pre-mount) and is only ever written to a positive value.
const measuredContentWidth = ref(0);

function handleContentWidth(width: number): void {
  measuredContentWidth.value = width;
}

// Pre-mount fallback ONLY: used for the single frame before DataViewLayout's ResizeObserver
// delivers its first real measurement, so auto-hide has something reasonable to work with
// instead of flashing a too-wide layout. Once a real measurement arrives, `availableContentWidth`
// never consults this again. Do not use this as a substitute for the real measurement — it was
// the hand-rolled estimate that caused the original ~23px drift (this formula can't see the
// flexbox gap between the content column and the detail panel, or the panel's own margins).
const fallbackContentWidth = computed(() => {
  const sidebarPx = isMobile.value ? 0 : preferences.layout.sidebarCollapsed ? 56 : 240;
  const contentPx = 48;
  const panelPx = detailPanelOpen.value ? PANEL_WIDTH_PX[panelSize.value] : 0;
  return Math.max(0, windowWidth.value - sidebarPx - contentPx - panelPx);
});

const availableContentWidth = computed(() =>
  measuredContentWidth.value > 0 ? measuredContentWidth.value : fallbackContentWidth.value,
);

const {
  allColumns,
  visibleColumns,
  hiddenColumnKeys,
  autoHiddenColumns,
  toggleColumn,
  resetColumns,
} = useColumnVisibility(availableContentWidth);

const tableColumns = computed(() =>
  allColumns.map((column) => ({
    key: column.key,
    label: column.labelKey ? t(column.labelKey) : column.label,
    align: column.align,
    sortable: column.key !== 'icon' && column.key !== 'links',
    size: column.size,
    minSize: column.minSize,
    maxSize: column.maxSize,
    flex: column.flex,
    priority: column.priority,
    // No cardPriority here — containers ships a hand-authored #card template (see
    // ContainersGroupedViews.vue), so DataTable's cardPriority-driven generic card
    // composition is never reached for this view.
    overflow: column.overflow,
    autoSize: column.autoSize,
    px: column.px,
    icon: column.key === 'icon',
    headerTooltip: column.headerTooltipKey ? t(column.headerTooltipKey) : undefined,
  })),
);

onMounted(() => {
  const saved = detailPanelStorage.read();
  if (!saved) {
    return;
  }

  const container = containers.value.find((entry) => entry.name === saved.name);
  if (container) {
    selectedContainer.value = container;
    activeDetailTab.value = saved.tab;
    detailPanelOpen.value = saved.panel;
    containerFullPage.value = saved.full;
    panelSize.value = saved.size;
  }
});

const openActionsMenu = ref<string | null>(null);
const actionsMenuStyle = ref<Record<string, string>>({});

// Estimated max menu heights — used so popovers flip above the trigger when
// available room below the viewport is shorter than the menu would render at.
// Slightly generous to bias toward correct behavior on the boundary.
const ACTIONS_MENU_ESTIMATED_HEIGHT_PX = 320;
const POPOVER_GAP_PX = 4;

type PopoverHorizontalAnchor = { right: number } | { left: number };

function buildPopoverStyle(
  rect: DOMRect,
  horizontalAnchor: PopoverHorizontalAnchor,
  estimatedHeightPx: number,
): Record<string, string> {
  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;
  const flipUp = spaceBelow < estimatedHeightPx && spaceAbove > spaceBelow;
  const verticalAnchor = flipUp
    ? { bottom: `${window.innerHeight - rect.top + POPOVER_GAP_PX}px` }
    : { top: `${rect.bottom + POPOVER_GAP_PX}px` };
  const horizontal =
    'right' in horizontalAnchor
      ? { right: `${horizontalAnchor.right}px` }
      : { left: `${horizontalAnchor.left}px` };
  return { position: 'fixed', ...verticalAnchor, ...horizontal };
}

function toggleActionsMenu(name: string, event: MouseEvent) {
  if (openActionsMenu.value === name) {
    openActionsMenu.value = null;
    return;
  }
  openActionsMenu.value = name;
  const button = event.currentTarget as HTMLElement;
  const rect = button.getBoundingClientRect();
  actionsMenuStyle.value = buildPopoverStyle(
    rect,
    { right: window.innerWidth - rect.right },
    ACTIONS_MENU_ESTIMATED_HEIGHT_PX,
  );
}

function closeActionsMenu() {
  openActionsMenu.value = null;
}

function handleGlobalClick() {
  openActionsMenu.value = null;
}

// Popovers are position:fixed and anchored at click-time via getBoundingClientRect;
// scrolling moves the trigger button while the popover stays put. Close on scroll
// to keep the popover from drifting away from its visual anchor. (The column picker
// manages its own open/close + scroll/click-outside handling internally — see
// DataTableColumnPicker.vue — so only the actions menu needs to be tracked here.)
function handleGlobalScroll() {
  if (openActionsMenu.value !== null) {
    openActionsMenu.value = null;
  }
}

useContainerSsePatchPipeline({
  containers,
  containerIdMap,
  containerMetaMap,
  selectedContainerId,
  loadContainers,
  loadDetailSecurityData,
  reconcileHoldsAgainstContainers,
  refreshServerNames,
  schedulePostTerminalReload,
});

onMounted(() => {
  document.addEventListener('click', handleGlobalClick);
  document.addEventListener('scroll', handleGlobalScroll, true);
});
onUnmounted(() => {
  document.removeEventListener('click', handleGlobalClick);
  document.removeEventListener('scroll', handleGlobalScroll, true);
});

const tt = (label: string) => ({ value: label, showDelay: 400 });

function hasRegistryError(container: Container): boolean {
  return typeof container.registryError === 'string' && container.registryError.trim().length > 0;
}

function registryErrorHost(container: Container): string | undefined {
  const url = container.registryUrl;
  if (!url || typeof url !== 'string') {
    return undefined;
  }
  const normalizedUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
  try {
    return new URL(normalizedUrl).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function registryErrorTooltip(container: Container): string {
  if (!hasRegistryError(container)) {
    return t('containersView.registryError.generic');
  }
  const host = registryErrorHost(container);
  if (host) {
    return t('containersView.registryError.detailWithRegistry', {
      registryHost: host,
      error: container.registryError,
    });
  }
  return t('containersView.registryError.detail', { error: container.registryError });
}

provide(containersViewTemplateContextKey, {
  fleet,
  fleetBulk,
  containerCardReflowForced,
  error,
  loading,
  containers,
  containerViewMode,
  showFilters,
  filteredContainers,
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
  hiddenColumnKeys,
  autoHiddenColumns,
  resetColumns,
  tt,
  groupByStack,
  groupByDependency,
  rechecking,
  recheckAll,
  renderGroups,
  toggleGroupCollapse,
  collapsedGroups,
  expandAllGroups,
  collapseAllGroups,
  allGroupsCollapsed,
  containerActionsEnabled,
  containerActionsDisabledReason,
  actionInProgress,
  cancelUpdate,
  isContainerUpdateInProgress,
  isContainerUpdateQueued,
  isContainerScanInProgress,
  isContainerRowLocked,
  updateAllInGroup,
  tableColumns,
  containerSortKey,
  containerSortAsc,
  selectedContainer,
  isCompact,
  selectContainer,
  tableActionStyle,
  openActionsMenu,
  toggleActionsMenu,
  openContainerGroupDialog,
  groupKeyForContainer: getEffectiveContainerGroup,
  updateContainer,
  confirmUpdate,
  confirmStop,
  startContainer,
  confirmRestart,
  scanContainer,
  confirmForceUpdate,
  confirmDependencyGroupUpdate,
  confirmBulkUpdate,
  skipUpdate,
  closeActionsMenu,
  confirmDelete,
  displayContainers,
  actionsMenuStyle,
  updateKindColor,
  maturityColor,
  hasRegistryError,
  registryErrorTooltip,
  containerPolicyTooltip,
  getContainerListPolicyState,
  serverBadgeColor,
  parseServer,
  registryColorBg,
  registryColorText,
  registryLabel: (registry, url, name) => registryLabel(registry, url, name, t),
  detailPanelOpen,
  isMobile,
  panelSize,
  closePanel,
  openFullPage,
  detailTabs,
  activeDetailTab,
  selectedRuntimeOrigins,
  runtimeOriginStyle,
  runtimeOriginLabel,
  selectedRuntimeDriftWarnings,
  selectedComposePaths,
  selectedLifecycleHooks,
  lifecycleHookTemplateVariables,
  selectedAutoRollbackConfig,
  selectedImageMetadata,
  formatTimestamp,
  detailVulnerabilityLoading,
  detailSbomLoading,
  loadDetailSecurityData,
  detailVulnerabilityError,
  vulnerabilitySummary,
  vulnerabilityTotal,
  vulnerabilityPreview,
  severityStyle,
  normalizeSeverity,
  getVulnerabilityPackage,
  selectedSbomFormat,
  loadDetailSbom,
  detailSbomError,
  sbomDocument,
  sbomEnabled,
  sbomComponentCount,
  sbomGeneratedAt,
  LOG_AUTO_FETCH_INTERVALS,
  containerAutoFetchInterval,
  getContainerLogs,
  containerLogRef,
  containerHandleLogScroll,
  containerScrollBlocked,
  containerResumeAutoScroll,
  previewLoading,
  recheckContainer,
  recheckingContainerId,
  runContainerPreview,
  policyInProgress,
  skipCurrentForSelected,
  snoozeSelected,
  snoozeDateInput,
  snoozeSelectedUntilDate,
  selectedSnoozeUntil,
  unsnoozeSelected,
  selectedSkipTags,
  selectedSkipDigests,
  clearSkipsSelected,
  selectedUpdatePolicy,
  selectedHasMaturityPolicy,
  selectedMaturityMode,
  selectedMaturityMinAgeDays,
  selectedMaturitySkipReleases,
  selectedMaturityReleaseFallbackDays,
  maturityModeInput,
  maturityMinAgeDaysInput,
  maturitySkipReleasesInput,
  maturityReleaseFallbackDaysInput,
  setMaturityPolicySelected,
  clearMaturityPolicySelected,
  confirmClearPolicy,
  clearPolicySelected,
  revertPolicySelected,
  selectedPolicyGroupFields,
  selectedPolicyGroupName,
  selectedPolicyOverriddenFields,
  selectedPolicyOverrideFields,
  policyMessage,
  policyError,
  removeSkipTagSelected,
  removeSkipDigestSelected,
  detailPreview,
  detailComposePreview,
  previewError,
  previewErrorAction,
  triggersLoading,
  detailTriggers,
  unassociatedTriggers,
  notificationSkips,
  getTriggerKey,
  triggerRunInProgress,
  runAssociatedTrigger,
  triggerMessage,
  triggerError,
  backupsLoading,
  detailBackups,
  rollbackInProgress,
  confirmRollback,
  rollbackToBackup,
  rollbackMessage,
  rollbackError,
  updateOperationsLoading,
  detailUpdateOperations,
  getOperationStatusStyle,
  formatOperationStatus,
  formatOperationPhase,
  formatRollbackReason,
  updateOperationsError,
  closeFullPage,
  filterContainerIds,
  clearContainerIdsFilter,
  updateMode,
});
</script>

<template>
  <DataViewLayout v-if="!containerFullPage" @content-width="handleContentWidth">
    <ContainersListContent :read-saved-search="readSavedSearch" @apply-saved-search="applySavedSearch">
      <template #view-switch>
        <div
          class="flex items-center dd-rounded overflow-hidden shrink-0"
          role="group"
          :aria-label="t('networkTopology.viewSwitch')">
          <AppButton
            v-for="option in viewOptions"
            :key="option.id"
            size="sm"
            variant="plain"
            weight="semibold"
            class="inline-flex min-h-11 items-center gap-1.5 px-3 md:min-h-8"
            :class="option.network === networkView ? 'dd-text dd-bg-elevated' : 'dd-text-secondary hover:dd-text hover:dd-bg-elevated'"
            :aria-pressed="String(option.network === networkView)"
            :data-test="option.id"
            @click="setNetworkView(option.network)">
            <AppIcon :name="option.icon" :size="14" />
            {{ t(option.labelKey) }}
          </AppButton>
        </div>
      </template>
      <template v-if="networkView" #alternate>
        <NetworkTopology
          :containers="displayContainers"
          :all-containers="containers"
          v-model:shared-only="sharedNetworksOnly"
          :indicators-of="networkViewIndicators"
          :loading="loading"
          :panel-open="detailPanelOpen"
          :selected-id="detailPanelOpen ? selectedContainer?.id : undefined"
          :filtered="activeFilterCount > 0 || !!filterSearch || filterContainerIds.size > 0"
          :filter-signature="filterSignature"
          @select="selectContainer"
          @filter-network="setNetworkFilter"
          @clear-filters="clearNetworkViewFilters" />
      </template>
    </ContainersListContent>
    <template #panel>
      <ContainerSideDetail />
    </template>
  </DataViewLayout>
  <ContainerFullPageDetail v-if="containerFullPage && selectedContainer" />
  <ContainerGroupDialog
    :container="containerGroupDialog"
    :initial-group="containerGroupDialogInitialGroup"
    :has-manual-override="containerGroupDialogHasManualOverride"
    :suggestions="containerGroupSuggestions"
    @close="closeContainerGroupDialog"
    @save="saveContainerGroupDialog"
    @clear="clearContainerGroupDialog" />
</template>
