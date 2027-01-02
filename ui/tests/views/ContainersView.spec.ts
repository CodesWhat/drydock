import { DOMWrapper, flushPromises } from '@vue/test-utils';
import { type ComponentOptions, computed, defineComponent, reactive, ref } from 'vue';
import { setI18nLocale } from '@/boot/i18n';
import AppSplitButton from '@/components/AppSplitButton.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import DataTable from '@/components/DataTable.vue';
import NetworkTopology from '@/components/NetworkTopology.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { resetDependencyGraphState, useDependencyGraph } from '@/composables/useDependencyGraph';
import { useToast } from '@/composables/useToast';
import { preferences } from '@/preferences/store';
import { getAgents } from '@/services/agent';
import { getSecurityRuntime } from '@/services/server';
import { getAllWatchers } from '@/services/watcher';
import { type SseBusEvent, useEventStreamStore } from '@/stores/eventStream';
import type { Container } from '@/types/container';
import ContainersView from '@/views/ContainersView.vue';
import { mountWithPlugins } from '../helpers/mount';

function publishSse(event: SseBusEvent, payload?: unknown) {
  useEventStreamStore().publish(event, payload);
}

const {
  mockRoute,
  mockRouterPush,
  mockRouterReplace,
  mockContainerActionsEnabled,
  mockLoadServerFeatures,
} = vi.hoisted(() => ({
  mockRoute: {
    name: 'containers',
    path: '/containers',
    params: {} as Record<string, unknown>,
    query: {} as Record<string, unknown>,
  },
  mockRouterPush: vi.fn().mockResolvedValue(undefined),
  mockRouterReplace: vi.fn().mockResolvedValue(undefined),
  mockContainerActionsEnabled: { value: true },
  mockLoadServerFeatures: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
  }),
}));

vi.mock('@/composables/useServerFeatures', () => ({
  useServerFeatures: () => ({
    featureFlags: computed(() => ({ containeractions: mockContainerActionsEnabled.value })),
    containerActionsEnabled: computed(() => mockContainerActionsEnabled.value),
    deleteEnabled: computed(() => true),
    loaded: computed(() => true),
    loading: computed(() => false),
    error: computed(() => null),
    loadServerFeatures: mockLoadServerFeatures,
    isFeatureEnabled: (name: string) =>
      name.toLowerCase() === 'containeractions' ? mockContainerActionsEnabled.value : false,
    containerActionsDisabledReason: computed(
      () => 'Container actions disabled by server configuration',
    ),
  }),
}));

// --- Mock all services ---
vi.mock('@/services/agent', () => ({
  getAgents: vi.fn().mockResolvedValue([]),
  getAgentRoster: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/services/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/server')>()),
  getSecurityRuntime: vi.fn(),
}));
vi.mock('@/services/watcher', () => ({
  getAllWatchers: vi.fn().mockResolvedValue([]),
  refreshWatcherInventory: vi.fn(),
}));
vi.mock('@/services/container', () => ({
  deleteContainer: vi.fn(),
  getAllContainers: vi.fn(),
  getContainerGroups: vi.fn().mockResolvedValue([]),
  getContainerLogs: vi.fn(),
  getContainerUpdateOperations: vi.fn().mockResolvedValue([]),
  getContainerSbom: vi.fn().mockResolvedValue({ format: 'spdx-json', document: {} }),
  getContainerTriggersWithReasons: vi
    .fn()
    .mockResolvedValue({ data: [], unassociatedTriggers: [], notificationSkips: [] }),
  getContainerVulnerabilities: vi.fn().mockResolvedValue({
    status: 'not-scanned',
    summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    vulnerabilities: [],
  }),
  getUpdateOperationById: vi.fn().mockResolvedValue(null),
  refreshAllContainers: vi.fn().mockResolvedValue([]),
  refreshContainer: vi.fn().mockResolvedValue({}),
  scanContainer: vi.fn().mockResolvedValue({}),
  runTrigger: vi.fn().mockResolvedValue({}),
  updateContainerPolicy: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/services/container-actions', () => ({
  startContainer: vi.fn(),
  updateContainer: vi.fn(),
  updateContainers: vi.fn(),
  stopContainer: vi.fn(),
  restartContainer: vi.fn(),
}));

vi.mock('@/services/backup', () => ({
  getBackups: vi.fn().mockResolvedValue([]),
  rollback: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/services/preview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/preview')>()),
  previewContainer: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/utils/container-mapper', () => ({
  mapApiContainers: vi.fn((x: any) => x),
}));

const mockSeedFromContainerList = vi.hoisted(() => vi.fn());
// Stand-in for the operations store's active-operation index, keyed by container id.
const mockStoreOperations = vi.hoisted(() => new Map<string, any>());

vi.mock('@/stores/operations', async () => {
  const hold = await import('@/stores/operationDisplayHold');
  const getOperationForContainer = (container: any, options: { ignoreHold?: boolean } = {}) =>
    (options.ignoreHold
      ? undefined
      : hold.useOperationDisplayHoldStore().getHeldOperation(container)) ??
    mockStoreOperations.get(container.id);
  return {
    useOperationStore: () => ({
      displayBatches: new Map(),
      byId: {},
      batchSummaries: {},
      getOperationByContainerId: vi.fn().mockReturnValue(undefined),
      getOperationForContainer,
      isContainerUpdateActive: (container: any, options?: { ignoreHold?: boolean }) =>
        getOperationForContainer(container, options) !== undefined,
      getBatchProgress: vi.fn().mockReturnValue(undefined),
      getActiveBatchProgress: vi.fn().mockReturnValue([]),
      captureDisplayBatch: vi.fn(),
      clearDisplayBatch: vi.fn(),
      getDisplayBatch: vi.fn().mockReturnValue(undefined),
      incrementDisplayBatchFailed: vi.fn(),
      incrementDisplayBatchSucceeded: vi.fn(),
      replaceDisplayBatches: vi.fn(),
      seedFromContainerList: (rows: any[], requestStartedAt: number) => {
        mockSeedFromContainerList(rows, requestStartedAt);
        for (const row of rows) {
          if (row?.updateOperation) {
            mockStoreOperations.set(row.id, row.updateOperation);
          }
        }
      },
      applyOperationChanged: vi.fn(),
      applyUpdateApplied: vi.fn(),
      applyUpdateFailed: vi.fn(),
      applyBatchCompleted: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }),
  };
});

vi.mock('@/utils/display', async (importOriginal) => ({
  bouncerColor: vi.fn(() => ({ bg: 'bg', text: 'text' })),
  maturityColor: vi.fn(() => ({ bg: 'bg', text: 'text' })),
  parseServer: vi.fn((s: string) => ({ name: s, env: null })),
  registryColorBg: vi.fn(() => 'bg'),
  registryColorText: vi.fn(() => 'text'),
  registryLabel: (await importOriginal<typeof import('@/utils/display')>()).registryLabel,
  serverBadgeColor: vi.fn(() => ({ bg: 'bg', text: 'text' })),
  suggestedTagColor: vi.fn(() => ({ bg: 'bg', text: 'text' })),
  updateKindColor: vi.fn(() => ({ bg: 'bg', text: 'text' })),
}));

// --- Mock composables ---
const mockFilteredContainers = ref<Container[]>([]);
const mockActiveFilterCount = ref(0);
const mockShowFilters = ref(false);
const mockClearFilters = vi.fn();
const mockFilterSearch = ref('');
const mockFilterStatus = ref('all');
const mockFilterRegistry = ref('all');
const mockFilterBouncer = ref('all');
const mockFilterServer = ref('all');
const mockFilterStack = ref('');
const mockFilterNetwork = ref('');
const mockFilterNetworkScope = ref('');
const mockFilterKinds = ref<string[]>([]);
const mockFilterHidePinned = ref(false);

vi.mock('@/composables/useContainerFilters', async () => {
  const { useFleetDimensions } = await import('@/composables/useFleetDimensions');
  return {
    useContainerFilters: vi.fn((containers) => ({
      fleet: useFleetDimensions(containers),
      filterSearch: mockFilterSearch,
      filterStatus: mockFilterStatus,
      filterRegistry: mockFilterRegistry,
      filterBouncer: mockFilterBouncer,
      filterServer: mockFilterServer,
      filterStack: mockFilterStack,
      filterNetwork: mockFilterNetwork,
      filterNetworkScope: mockFilterNetworkScope,
      setNetworkFilter: (name: string, scope = '') => {
        mockFilterNetwork.value = name;
        mockFilterNetworkScope.value = name ? scope : '';
      },
      filterKinds: mockFilterKinds,
      filterHidePinned: mockFilterHidePinned,
      showFilters: mockShowFilters,
      activeFilterCount: mockActiveFilterCount,
      filteredContainers: mockFilteredContainers,
      clearFilters: mockClearFilters,
    })),
  };
});

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: vi.fn(() => ({
    isMobile: mockIsMobile,
    windowNarrow: mockWindowNarrow,
    windowWidth: mockWindowWidth,
  })),
}));

const mockIsMobile = ref(false);
const mockWindowNarrow = ref(false);
const mockWindowWidth = ref(1440);

const mockVisibleColumns = ref(
  new Set([
    'icon',
    'name',
    'version',
    'softwareVersion',
    'kind',
    'status',
    'bouncer',
    'server',
    'registry',
  ]),
);

vi.mock('@/composables/useColumnVisibility', () => ({
  useColumnVisibility: vi.fn(() => ({
    allColumns: [
      { key: 'icon', label: '', align: 'text-center', required: true },
      { key: 'name', label: 'Container', align: 'text-left', required: true },
      { key: 'version', label: 'Tag', align: 'text-center', required: false },
      { key: 'softwareVersion', label: 'Version', align: 'text-center', required: false },
      { key: 'kind', label: 'Kind', align: 'text-center', required: false },
      { key: 'status', label: 'Status', align: 'text-center', required: false },
      { key: 'bouncer', label: 'Bouncer', align: 'text-center', required: false },
      { key: 'server', label: 'Host', align: 'text-center', required: false },
      { key: 'registry', label: 'Registry', align: 'text-center', required: false },
    ],
    visibleColumns: mockVisibleColumns,
    autoHiddenColumns: computed(() => []),
    hiddenColumnKeys: computed(() => []),
    toggleColumn: vi.fn(),
    resetColumns: vi.fn(),
  })),
}));

const mockContainerScrollBlocked = ref(false);
const mockContainerAutoFetchInterval = ref(0);

vi.mock('@/composables/useLogViewerBehavior', () => ({
  useLogViewport: () => ({
    logContainer: ref(null),
    scrollBlocked: mockContainerScrollBlocked,
    scrollToBottom: vi.fn(),
    handleLogScroll: vi.fn(),
    resumeAutoScroll: vi.fn(),
  }),
  useAutoFetchLogs: () => ({ autoFetchInterval: mockContainerAutoFetchInterval }),
  LOG_AUTO_FETCH_INTERVALS: [
    { label: 'Off', value: 0 },
    { label: '2s', value: 2000 },
    { label: '5s', value: 5000 },
    { label: '10s', value: 10000 },
    { label: '30s', value: 30000 },
  ],
}));

const mockSelectedContainer = ref<Container | null>(null);
const mockDetailPanelOpen = ref(false);
const mockContainerFullPage = ref(false);
const mockActiveDetailTab = ref('overview');
const mockPanelSize = ref<'sm' | 'md' | 'lg'>('sm');
const mockSelectContainer = vi.fn();
const mockDetailPanelStorageRead = vi.fn(() => null);

vi.mock('@/composables/useDetailPanel', () => ({
  useDetailPanel: vi.fn(() => ({
    selectedContainer: mockSelectedContainer,
    detailPanelOpen: mockDetailPanelOpen,
    activeDetailTab: mockActiveDetailTab,
    panelSize: mockPanelSize,
    containerFullPage: mockContainerFullPage,
    panelFlex: computed(() => '0 0 30%'),
    detailTabs: [
      { id: 'overview', label: 'Overview', icon: 'info' },
      { id: 'logs', label: 'Logs', icon: 'logs' },
      { id: 'actions', label: 'Actions', icon: 'triggers' },
    ],
    selectContainer: mockSelectContainer,
    openFullPage: vi.fn(),
    closeFullPage: vi.fn(),
    closePanel: vi.fn(),
  })),
  useDetailPanelStorage: vi.fn(() => ({
    read: mockDetailPanelStorageRead,
    write: vi.fn(),
    remove: vi.fn(),
  })),
}));

// --- Stub child components ---
const childStubs = {
  DataViewLayout: defineComponent({
    emits: ['content-width'],
    template: '<div class="data-view-layout"><slot /><slot name="panel" /></div>',
  }),
  DataFilterBar: defineComponent({
    props: [
      'modelValue',
      'showFilters',
      'filteredCount',
      'totalCount',
      'activeFilterCount',
      'hideViewToggle',
    ],
    emits: ['update:modelValue', 'update:showFilters'],
    template: `
      <div class="data-filter-bar" :data-model-value="modelValue" :data-hide-view-toggle="String(!!hideViewToggle)">
        <button type="button" data-test="set-container-view-cards" @click="$emit('update:modelValue', 'cards')">
          Cards
        </button>
        <button type="button" data-test="set-container-view-table" @click="$emit('update:modelValue', 'table')">
          Table
        </button>
        <slot name="sort" />
        <slot v-if="showFilters" name="filters" />
        <slot name="extra-buttons" />
        <slot name="left" />
        <slot name="center" />
      </div>
    `,
  }),
  DataTable: defineComponent({
    props: [
      'columns',
      'rows',
      'rowKey',
      'sortKey',
      'sortAsc',
      'selectedKey',
      'showActions',
      'virtualScroll',
      'virtualRowHeight',
      'virtualMaxHeight',
      'rowHeight',
      'maxHeight',
      'fullWidthRow',
      'rowInteractive',
      'rowClass',
      'preferCards',
      'hoistCardSort',
    ],
    emits: ['update:card-reflow-forced'],
    template: `
      <div class="data-table" :data-prefer-cards="String(preferCards)" :data-hoist-card-sort="String(!!hoistCardSort)">
        <div v-for="row in rows" :key="rowKey ? (typeof rowKey === 'function' ? rowKey(row) : row[rowKey]) : row.id ?? row.name">
          <slot v-if="typeof fullWidthRow === 'function' && fullWidthRow(row)" name="full-row" :row="row" />
          <div v-else class="data-table-first-row">
            <slot name="cell-name" :row="row" />
            <slot name="cell-version" :row="row" />
            <slot name="cell-status" :row="row" />
            <slot name="cell-registry" :row="row" />
            <slot name="actions" :row="row" />
          </div>
        </div>
      </div>
    `,
  }),
  DetailPanel: {
    template: '<div class="detail-panel"><slot name="header" /><slot /></div>',
    props: ['open', 'isMobile', 'size', 'showSizeControls', 'showFullPage'],
  },
  EmptyState: {
    template: '<div class="empty-state">{{ message }}</div>',
    props: ['icon', 'message', 'showClear'],
  },
  ContainerLogs: {
    template:
      '<div data-test="container-logs-stub" :data-id="containerId" :data-name="containerName" :data-compact="compact === undefined ? `false` : `true`">{{ containerName }}</div>',
    props: ['containerId', 'containerName', 'compact'],
  },
  UpdateMaturityBadge: {
    template: '<span data-test="update-maturity-badge" v-if="maturity">{{ maturity }}</span>',
    props: ['maturity', 'tooltip', 'size'],
  },
  SuggestedTagBadge: {
    template: '<span data-test="suggested-tag-badge" v-if="tag">{{ tag }}</span>',
    props: ['tag', 'currentTag'],
  },
  ReleaseNotesLink: {
    template:
      '<span data-test="release-notes-link"><a v-if="releaseLink" :href="releaseLink">Release notes</a></span>',
    props: ['releaseNotes', 'releaseLink'],
  },
};

import {
  getAllContainers,
  getContainerGroups,
  getContainerSbom,
  getContainerUpdateOperations,
  getContainerVulnerabilities,
  refreshAllContainers,
  refreshContainer,
  scanContainer,
  updateContainerPolicy,
} from '@/services/container';
import {
  updateContainer as apiUpdateContainer,
  updateContainers as apiUpdateContainers,
} from '@/services/container-actions';

const mockGetAllContainers = getAllContainers as ReturnType<typeof vi.fn>;
const mockRefreshAllContainers = refreshAllContainers as ReturnType<typeof vi.fn>;
const mockGetContainerGroups = getContainerGroups as ReturnType<typeof vi.fn>;
const mockGetContainerUpdateOperations = getContainerUpdateOperations as ReturnType<typeof vi.fn>;
const mockGetContainerVulnerabilities = getContainerVulnerabilities as ReturnType<typeof vi.fn>;
const mockGetContainerSbom = getContainerSbom as ReturnType<typeof vi.fn>;
const mockScanContainer = scanContainer as ReturnType<typeof vi.fn>;
const mockRefreshContainer = refreshContainer as ReturnType<typeof vi.fn>;
const mockUpdateContainerPolicy = updateContainerPolicy as ReturnType<typeof vi.fn>;
const mockApiUpdate = apiUpdateContainer as ReturnType<typeof vi.fn>;
const mockApiUpdateBulk = apiUpdateContainers as ReturnType<typeof vi.fn>;
const mountedWrappers: Array<{ unmount: () => void }> = [];

// Test-only: fixture rows carry the operation the mocked operations store
// should report for them. The real Container type has no such field.
type FixtureContainer = Container & {
  updateOperation?: {
    id: string;
    status: 'queued' | 'in-progress';
    phase: string;
    updatedAt: string;
    batchId?: string;
    queuePosition?: number;
    queueTotal?: number;
  };
};

function makeContainer(overrides: Partial<FixtureContainer> = {}): FixtureContainer {
  const defaultName = overrides.name ?? 'nginx';
  const defaultServer = overrides.server ?? 'Local';
  return {
    id: 'c1',
    identityKey: overrides.identityKey ?? `::${defaultServer}::${defaultName}`,
    name: defaultName,
    image: 'nginx',
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: defaultServer,
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

async function mountContainersView(
  containers: FixtureContainer[] = [],
  apiContainersInput?: any[],
  options: { initialFilterKinds?: string[]; realTable?: boolean } = {},
) {
  // The API returns raw objects; mapApiContainers transforms them
  const apiContainers =
    apiContainersInput ??
    containers.map((c) => ({
      ...c,
      displayName: c.name,
    }));
  mockGetAllContainers.mockResolvedValue(apiContainers);
  for (const c of containers) {
    if (c.updateOperation) {
      mockStoreOperations.set(c.id, c.updateOperation);
    }
  }

  const { mapApiContainers } = await import('@/utils/container-mapper');
  (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(containers);

  // Sync the filteredContainers mock with the containers we're providing
  mockFilteredContainers.value = containers;
  mockActiveFilterCount.value = 0;
  mockFilterSearch.value = '';
  mockFilterStatus.value = 'all';
  mockFilterRegistry.value = 'all';
  mockFilterBouncer.value = 'all';
  mockFilterServer.value = 'all';
  mockFilterStack.value = '';
  mockFilterNetwork.value = '';
  mockFilterNetworkScope.value = '';
  mockFilterKinds.value = options.initialFilterKinds ?? [];
  mockFilterHidePinned.value = false;
  mockSelectedContainer.value = null;
  mockDetailPanelOpen.value = false;
  mockContainerFullPage.value = false;
  mockActiveDetailTab.value = 'overview';

  const wrapper = mountWithPlugins(ContainersView, {
    global: {
      stubs: { ...childStubs, ...(options.realTable ? { DataTable } : {}) },
    },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

describe('ContainersView', () => {
  describe('network view', () => {
    let stopRouteSync: (() => void) | undefined;
    const networked = (overrides: Partial<FixtureContainer> = {}) => {
      const container = makeContainer(overrides);
      container.details.networks = ['frontend'];
      return container;
    };
    const diagram = (wrapper: Awaited<ReturnType<typeof mountContainersView>>) =>
      wrapper.find('[data-test="network-topology"]');

    beforeEach(() => {
      vi.clearAllMocks();
      mockRoute.query = {};
    });
    afterEach(() => {
      stopRouteSync?.();
      stopRouteSync = undefined;
      mockRoute.query = {};
      preferences.containers.fleet.labelKey = '';
      preferences.containers.fleet.labelValue = '';
      preferences.containers.fleet.labelMatch = 'exists';
      mockRouterReplace.mockReset();
      mockRouterReplace.mockResolvedValue(undefined);
      mockRouterPush.mockReset();
      mockRouterPush.mockResolvedValue(undefined);
    });

    /** Feed a real router back into the mocked, reactive route. */
    async function withRouter(url: string) {
      const { createRouter, createMemoryHistory } =
        await vi.importActual<typeof import('vue-router')>('vue-router');
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/containers', component: defineComponent({ template: '<div />' }) }],
      });
      await router.push(url);
      mockRoute.query = reactive({ ...router.currentRoute.value.query });
      stopRouteSync = router.afterEach((to) => {
        for (const key of Object.keys(mockRoute.query)) delete mockRoute.query[key];
        Object.assign(mockRoute.query, to.query);
      });
      mockRouterReplace.mockImplementation((location) => router.replace(location));
      mockRouterPush.mockImplementation((location) => router.push(location));
      return router;
    }

    it('switches between the list and the network view and keeps it in the URL', async () => {
      const wrapper = await mountContainersView([networked()]);
      expect(diagram(wrapper).exists()).toBe(false);
      const list = wrapper.get('[data-test="show-list"]');
      const network = wrapper.get('[data-test="show-network"]');
      expect(list.text()).toBe('List');
      expect(network.text()).toBe('Network');
      expect(list.attributes('aria-pressed')).toBe('true');

      await list.trigger('click');
      expect(mockRouterPush).not.toHaveBeenCalled();

      await network.trigger('click');
      expect(mockRouterPush).toHaveBeenLastCalledWith({ query: { view: 'network' } });
      expect(diagram(wrapper).exists()).toBe(true);
      expect(network.attributes('aria-pressed')).toBe('true');

      await list.trigger('click');
      expect(mockRouterPush).toHaveBeenLastCalledWith({ query: {} });
      expect(diagram(wrapper).exists()).toBe(false);
    });

    it('opens in the network view from the URL and shows the filtered rows only', async () => {
      mockRoute.query = { view: 'network' };
      const wrapper = await mountContainersView([networked()]);
      expect(diagram(wrapper).exists()).toBe(true);
      expect(wrapper.findAll('[data-test="container-node"]')).toHaveLength(1);
      mockFilteredContainers.value = [];
      await flushPromises();
      expect(wrapper.findAll('[data-test="container-node"]')).toHaveLength(0);
    });

    it('opens the detail panel from a node and filters from a network', async () => {
      mockRoute.query = { view: 'network' };
      const row = networked();
      const wrapper = await mountContainersView([row]);
      await wrapper.get('[data-test="container-node"]').trigger('click');
      expect(mockSelectContainer).toHaveBeenCalledWith(expect.objectContaining({ id: row.id }));
      mockSelectedContainer.value = row;
      mockDetailPanelOpen.value = true;
      await flushPromises();
      expect(wrapper.get('[data-test="container-node"]').attributes('aria-current')).toBe('true');
      await wrapper.get('[data-test="filter-network"]').trigger('click');
      await flushPromises();
      expect(mockFilterNetwork.value).toBe('frontend');
      expect(mockRouterReplace.mock.calls.at(-1)?.[0].query).toEqual({
        view: 'network',
        filterNetwork: 'frontend',
        filterNetworkScope: JSON.stringify([row.agent ?? '', row.watcher ?? '']),
      });
    });

    it('restores a scoped network URL and keeps plain-name links fleet-wide', async () => {
      const scope = JSON.stringify(['nas', 'docker']);
      const link = '/containers?view=network&filterNetwork=bridge';
      const router = await withRouter(`${link}&filterNetworkScope=${encodeURIComponent(scope)}`);
      await mountContainersView([networked()]);
      expect(mockFilterNetwork.value).toBe('bridge');
      expect(mockFilterNetworkScope.value).toBe(scope);

      await router.push(link);
      await flushPromises();
      expect(mockFilterNetwork.value).toBe('bridge');
      expect(mockFilterNetworkScope.value).toBe('');
    });

    it('clears the filters and a linked container list from the empty state', async () => {
      mockRoute.query = { view: 'network', containerIds: 'gone' };
      const wrapper = await mountContainersView([networked()]);
      const view = wrapper.findComponent(NetworkTopology);
      expect(view.props()).toMatchObject({ filtered: true, containers: [] });
      expect(view.props('allContainers')).toHaveLength(1);
      view.vm.$emit('clear-filters');
      await flushPromises();
      expect(mockClearFilters).toHaveBeenCalled();
      expect(view.props('filtered')).toBe(false);
      view.vm.$emit('clear-filters');
      expect(mockClearFilters).toHaveBeenCalledTimes(2);
    });

    it('keeps the shared networks toggle in the URL', async () => {
      mockRoute.query = { view: 'network', sharedNetworks: 'true' };
      const wrapper = await mountContainersView([networked()]);
      const view = wrapper.findComponent(NetworkTopology);
      expect(view.props('sharedOnly')).toBe(true);
      expect(wrapper.find('[data-test="network-node"]').exists()).toBe(false);
      await view.get('[role="switch"]').trigger('click');
      await flushPromises();
      expect(view.props('sharedOnly')).toBe(false);
      expect(mockRouterReplace.mock.calls.at(-1)?.[0].query).toEqual({ view: 'network' });
      // The router mock doesn't move the route, so follow the replace by hand.
      mockRoute.query = { view: 'network' };
      await flushPromises();
      await view.get('[role="switch"]').trigger('click');
      await flushPromises();
      expect(mockRouterReplace.mock.calls.at(-1)?.[0].query).toEqual({
        view: 'network',
        sharedNetworks: 'true',
      });
    });

    it('gives the view the list policy indicators', async () => {
      mockRoute.query = { view: 'network' };
      const row = { ...networked(), tagPinGated: true };
      const wrapper = await mountContainersView([row]);
      const indicatorsOf = wrapper.findComponent(NetworkTopology).props('indicatorsOf');
      expect(indicatorsOf(row).map((indicator: { id: string }) => indicator.id)).toContain(
        'pinned',
      );
    });

    it('applies stack, network and label filters from the URL', async () => {
      mockRoute.query = { filterStack: 'shop', filterNetwork: 'proxy', filterLabel: 'tier=front' };
      const wrapper = await mountContainersView([networked()]);
      const vm = wrapper.vm as any;
      expect(mockFilterStack.value).toBe('shop');
      expect(mockFilterNetwork.value).toBe('proxy');
      expect(vm.fleet.labelKey.value).toBe('tier');
      expect(vm.fleet.labelMatch.value).toBe('equals');
      expect(vm.fleet.labelValue.value).toBe('front');
    });

    it('writes stack, network and label filters to the URL and clears them', async () => {
      const router = await withRouter('/containers');
      const wrapper = await mountContainersView([networked()]);
      const vm = wrapper.vm as any;
      mockFilterStack.value = 'shop';
      mockFilterNetwork.value = 'proxy';
      vm.fleet.labelMatch.value = 'missing';
      vm.fleet.labelKey.value = 'tier';
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({
        filterStack: 'shop',
        filterNetwork: 'proxy',
        filterLabel: '!tier',
      });
      await router.push('/containers?filterStack=&filterNetwork=&filterLabel=');
      await flushPromises();
      expect(mockFilterStack.value).toBe('');
      expect(mockFilterNetwork.value).toBe('');
      expect(vm.fleet.labelKey.value).toBe('');
      expect(router.currentRoute.value.query).toEqual({});
    });

    it('preserves literal label keys through route updates', async () => {
      const router = await withRouter('/containers');
      const wrapper = await mountContainersView([networked()]);
      const vm = wrapper.vm as any;
      vm.fleet.labelMatch.value = 'equals';
      vm.fleet.labelKey.value = '!a=b';
      vm.fleet.labelValue.value = 'c=d';
      await flushPromises();
      expect(router.currentRoute.value.query.filterLabel).toBe('"!a=b"=c=d');
      const sharedUrl = router.currentRoute.value.fullPath;

      await router.push('/containers?filterLabel=tier');
      await flushPromises();
      await router.push(sharedUrl);
      await flushPromises();
      expect(vm.fleet.labelMatch.value).toBe('equals');
      expect(vm.fleet.labelKey.value).toBe('!a=b');
      expect(vm.fleet.labelValue.value).toBe('c=d');
    });

    it('clears stack and network filters when a search deep link arrives', async () => {
      const router = await withRouter('/containers');
      await mountContainersView([networked()]);
      mockFilterStack.value = 'shop';
      mockFilterNetwork.value = 'proxy';
      await flushPromises();
      await router.push('/containers?q=nginx');
      await flushPromises();
      expect(mockFilterStack.value).toBe('');
      expect(mockFilterNetwork.value).toBe('');
    });

    it('keeps filters when back and forward move between the views', async () => {
      const router = await withRouter('/containers?q=ngi');
      const wrapper = await mountContainersView([networked()]);
      await wrapper.get('[data-test="show-network"]').trigger('click');
      await flushPromises();
      mockFilterNetwork.value = 'frontend';
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({
        q: 'ngi',
        view: 'network',
        filterNetwork: 'frontend',
      });

      router.back();
      await flushPromises();
      expect(diagram(wrapper).exists()).toBe(false);
      expect(mockFilterNetwork.value).toBe('frontend');
      expect(router.currentRoute.value.query).toEqual({ q: 'ngi', filterNetwork: 'frontend' });

      // Memory history drops forward entries on replace, unlike a browser; restore that URL.
      await router.push('/containers?q=ngi&view=network&filterNetwork=frontend');
      await flushPromises();
      expect(diagram(wrapper).exists()).toBe(true);
      expect(mockFilterNetwork.value).toBe('frontend');
      expect(router.currentRoute.value.query).toEqual({
        q: 'ngi',
        view: 'network',
        filterNetwork: 'frontend',
      });
    });
  });

  describe('registry display localization', () => {
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1440);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      setI18nLocale('en');
    });

    it.each([
      ['fr', 'Personnalisé', 'table'],
      ['fr', 'Personnalisé', 'cards'],
      ['fr', 'Personnalisé', 'detail'],
      ['ar', 'مخصص', 'table'],
      ['ar', 'مخصص', 'cards'],
      ['ar', 'مخصص', 'detail'],
    ] as const)('localizes the %s fallback in %s (%s)', async (locale, label, surface) => {
      const container = makeContainer({ registry: 'custom' });
      const wrapper = await mountContainersView([container], undefined, { realTable: true });
      setI18nLocale(locale);
      if (surface === 'cards') {
        await wrapper.find('[data-test="set-container-view-cards"]').trigger('click');
      }
      if (surface === 'detail') {
        mockSelectedContainer.value = container;
        mockDetailPanelOpen.value = true;
        mockContainerFullPage.value = true;
      }
      await flushPromises();
      if (surface === 'cards') {
        expect(wrapper.findComponent({ name: 'DataTable' }).props('preferCards')).toBe(true);
        expect(wrapper.find('[data-test="dd-card"]').exists()).toBe(true);
      }
      const selector =
        surface === 'detail'
          ? '[data-test="container-full-page-detail"]'
          : surface === 'cards'
            ? '[data-test="container-card-registry-text"]'
            : '[data-test="container-registry-text"]';
      expect(wrapper.find(selector).text()).toContain(label);
      expect(wrapper.find(selector).text()).not.toContain('Custom');
    });

    it('updates the displayed fallback when the locale changes without reloading containers', async () => {
      const wrapper = await mountContainersView([makeContainer({ registry: 'custom' })]);
      const requests = mockGetAllContainers.mock.calls.length;
      for (const [locale, label] of [
        ['fr', 'Personnalisé'],
        ['ar', 'مخصص'],
      ] as const) {
        setI18nLocale(locale);
        await flushPromises();
        expect(wrapper.find('[data-test="container-registry-text"]').text()).toBe(label);
      }
      expect(mockGetAllContainers).toHaveBeenCalledTimes(requests);
    });

    it.each([
      [{ registry: 'dockerhub' }, 'Dockerhub'],
      [{ registry: 'ghcr' }, 'GHCR'],
      [{ registry: 'custom', registryUrl: 'https://registry.example/v2' }, 'registry.example'],
      [{ registry: 'custom', registryName: 'Private Registry' }, 'Private Registry'],
    ] as const)('preserves registry identity %j', async (registry, label) => {
      const wrapper = await mountContainersView([makeContainer(registry)]);
      setI18nLocale('fr');
      await flushPromises();
      expect(wrapper.find('[data-test="container-registry-text"]').text()).toBe(label);
    });
  });

  it.each(['Enter', ' '])('isolates split-button %s from the real table row', async (key) => {
    const previous = preferences.containers.tableActions;
    preferences.containers.tableActions = 'buttons';
    try {
      const wrapper = await mountContainersView(
        [makeContainer({ newTag: '2.0.0', updateKind: 'major' })],
        undefined,
        { realTable: true },
      );
      for (const button of wrapper.getComponent(AppSplitButton).findAll('button')) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        button.element.dispatchEvent(event);
        await flushPromises();
        expect(mockSelectContainer).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(false);
      }
    } finally {
      preferences.containers.tableActions = previous;
    }
  });

  it.each([
    ['hard', false, 'muted', true, false],
    ['hard', true, 'muted', true, false],
    ['soft', false, 'warning', false, false],
    ['soft', true, 'success', true, true],
    ['ready', false, 'success', false, false],
    ['ready', true, 'success', true, true],
  ] as const)(
    'preserves %s split actions with row locked=%s',
    async (state, locked, variant, primaryDisabled, menuDisabled) => {
      preferences.containers.tableActions = 'buttons';
      const dialog = useConfirmDialog();
      dialog.dismiss();
      const container = makeContainer({
        newTag: '2.0.0',
        updateKind: 'major',
        updateEligibility: {
          eligible: state === 'ready',
          evaluatedAt: '2026-09-13T12:00:00Z',
          blockers:
            state === 'ready'
              ? []
              : [
                  {
                    reason: state === 'hard' ? 'security-scan-blocked' : 'snoozed',
                    severity: state === 'hard' ? 'hard' : 'soft',
                    actionable: false,
                    message: 'Existing policy warning',
                  },
                ],
        },
        ...(locked
          ? {
              updateOperation: {
                id: 'operation-c1',
                status: 'in-progress' as const,
                phase: 'pulling' as const,
                updatedAt: '2026-09-13T12:00:00Z',
              },
            }
          : {}),
      });
      const wrapper = await mountContainersView([container], undefined, { realTable: true });
      const split = wrapper.getComponent(AppSplitButton);
      expect(split.props('variant')).toBe(variant);
      expect(split.classes().includes('opacity-50')).toBe(locked && state !== 'hard');
      expect(split.classes().includes('min-w-[110px]')).toBe(state === 'hard');
      const [primary, menu] = split.findAll('button');
      expect(primary.element.disabled).toBe(primaryDisabled);
      expect(menu.element.disabled).toBe(menuDisabled);
      expect(primary.text()).toBe(state === 'hard' ? 'Blocked' : 'Update');
      expect(primary.get('[data-icon]').attributes('data-icon')).toBe(
        state === 'hard' ? 'lock' : 'cloud-download',
      );
      expect(primary.get('[data-icon]').attributes('data-size')).toBe('14');
      vi.spyOn(menu.element, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(80, 680, 320, 20),
      );
      menu.element.click();
      await flushPromises();
      const dropdown = document.querySelector<HTMLElement>('.z-modal.min-w-\\[160px\\]');
      if (menuDisabled) {
        expect(dropdown).toBeNull();
      } else {
        expect(dropdown?.style.bottom).toBe(`${window.innerHeight - 680 + 4}px`);
        expect(menu.classes()).toContain(state === 'hard' ? 'dd-bg-elevated' : 'brightness-125');
        menu.element.click();
        await flushPromises();
        expect(document.querySelector('.z-modal.min-w-\\[160px\\]')).toBeNull();
      }
      expect(dialog.visible.value).toBe(false);
      primary.element.click();
      await flushPromises();
      expect(dialog.visible.value).toBe(!primaryDisabled);
      if (!primaryDisabled) {
        expect(dialog.current.value?.message).toContain('nginx');
        expect(dialog.current.value?.message.includes('Existing policy warning')).toBe(
          state === 'soft',
        );
      }
      expect(mockSelectContainer).not.toHaveBeenCalled();
      expect(mockApiUpdate).not.toHaveBeenCalled();
      dialog.dismiss();
    },
  );

  it.each([false, true])(
    'renders and clears the real preview API recovery link in full-page=%s',
    async (fullPage) => {
      const previewService = await import('@/services/preview');
      const actualPreviewService =
        await vi.importActual<typeof import('@/services/preview')>('@/services/preview');
      const container = makeContainer({ newTag: '1.1.0' });
      const wrapper = await mountContainersView([container]);
      mockSelectedContainer.value = container;
      mockDetailPanelOpen.value = true;
      mockContainerFullPage.value = fullPage;
      mockActiveDetailTab.value = 'actions';
      await flushPromises();

      const fetchSpy = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'registry-auth-failed',
            message: 'Registry credentials expired',
            action: { code: 'open-registry-settings', href: '/registries' },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const previousFetch = globalThis.fetch;
      globalThis.fetch = fetchSpy;
      onTestFinished(() => {
        globalThis.fetch = previousFetch;
      });
      vi.mocked(previewService.previewContainer).mockImplementationOnce(
        actualPreviewService.previewContainer,
      );
      const previewButton = wrapper
        .findAll('button')
        .find((button) => button.text() === 'Preview update');
      expect(previewButton).toBeDefined();
      await previewButton!.trigger('click');
      await flushPromises();

      expect(fetchSpy).toHaveBeenCalledWith('/api/v1/containers/c1/preview', {
        method: 'POST',
        credentials: 'include',
      });
      expect(wrapper.text()).toContain('Registry credentials expired');
      const recovery = wrapper.get('[data-test="preview-error-action"]');
      expect(recovery.attributes('href')).toBe('/registries');
      expect(recovery.text()).toBe('Open registry settings');

      vi.mocked(previewService.previewContainer).mockResolvedValueOnce({
        currentImage: 'nginx:1.0.0',
        newImage: 'nginx:1.1.0',
        updateKind: { kind: 'tag' },
      });
      await previewButton!.trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="preview-error-action"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('Registry credentials expired');
      expect(wrapper.text()).toContain('nginx:1.1.0');
    },
  );

  it('seeds the operations store from the list with the pre-request timestamp', async () => {
    const before = Date.now();
    const wrapper = await mountContainersView([makeContainer({ id: 'seeded', name: 'seeded' })]);
    mockSeedFromContainerList.mockClear();
    await (wrapper.vm as any).loadContainers();
    expect(mockSeedFromContainerList).toHaveBeenCalledTimes(1);
    const [rows, requestStartedAt] = mockSeedFromContainerList.mock.calls[0];
    expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'seeded' })]));
    expect(requestStartedAt).toBeGreaterThanOrEqual(before);
    expect(requestStartedAt).toBeLessThanOrEqual(Date.now());
  });

  it('no longer renders fleet health above the container list (#1686)', async () => {
    const wrapper = await mountContainersView([makeContainer({ id: 'local', name: 'local' })]);
    expect(wrapper.find('[data-test="fleet-health-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="fleet-health-reload"]').exists()).toBe(false);
  });
  it('plans fleet Update all from live filtered rows without changing selection', async () => {
    const { useContainerSelection } = await import('@/composables/useContainerSelection');
    const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
    const ready = makeContainer({
      id: 'ready',
      name: 'ready',
      newTag: '1.0.1',
      updateKind: 'patch',
    });
    const hidden = makeContainer({
      id: 'hidden',
      name: 'hidden',
      newTag: '1.0.1',
      updateKind: 'patch',
    });
    const wrapper = await mountContainersView([ready, hidden]);
    const vm = wrapper.vm as any;
    mockFilteredContainers.value = [ready];
    await flushPromises();
    useContainerSelection().toggle('hidden');
    const bulkMenu = wrapper.get('[data-test="fleet-bulk-menu"]');
    expect(bulkMenu.attributes('open')).toBeUndefined();
    await bulkMenu.get('summary').trigger('click');
    expect(bulkMenu.attributes('open')).toBeDefined();
    expect(wrapper.find('[data-test="fleet-bulk-update"]').exists()).toBe(true);
    expect(vm.fleetBulk?.canUpdate.value).toBe(true);
    await wrapper.get('[data-test="fleet-bulk-update"]').trigger('click');
    expect(useConfirmDialog().current.value?.message).toContain('ready');
    expect(useConfirmDialog().current.value?.message).not.toContain('hidden');
    expect(mockApiUpdateBulk).not.toHaveBeenCalled();
    mockFilteredContainers.value = [hidden];
    await useConfirmDialog().accept();
    await flushPromises();
    expect(mockApiUpdateBulk).toHaveBeenCalledWith(['ready']);
    expect(useContainerSelection().selectedIds.value).toEqual(new Set(['hidden']));
    useContainerSelection().clear();
  });

  it('confirms a frozen patch-only snooze scope and applies container-wide policies once', async () => {
    const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
    const patch = makeContainer({
      id: 'patch',
      name: 'patch',
      newTag: '1.0.1',
      updateKind: 'patch',
    });
    const minor = makeContainer({
      id: 'minor',
      name: 'minor',
      newTag: '1.1.0',
      updateKind: 'minor',
    });
    const wrapper = await mountContainersView([patch, minor]);
    const vm = wrapper.vm as any;
    expect(vm.fleetBulk?.patchCount.value).toBe(1);
    await wrapper.get('[data-test="fleet-bulk-snooze"]').trigger('click');
    expect(useConfirmDialog().current.value?.message).toContain('all updates');
    expect(mockUpdateContainerPolicy).not.toHaveBeenCalled();
    mockFilteredContainers.value = [minor];
    await useConfirmDialog().accept();
    expect(mockUpdateContainerPolicy).toHaveBeenCalledExactlyOnceWith('patch', 'snooze', {
      days: 7,
    });
    expect(vm.fleetBulk.summary.value).toContain('1');
  });

  it('wires snooze duration/date controls and renders failure and success summaries', async () => {
    const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
    const patch = makeContainer({
      id: 'patch',
      name: 'patch',
      newTag: '1.0.1',
      updateKind: 'patch',
    });
    const wrapper = await mountContainersView([patch]);
    expect(wrapper.get('[data-test="fleet-snooze-duration"] option[value="1"]').text()).toBe(
      '1 day',
    );
    expect(wrapper.findAll('span').map((span) => span.text())).toContain('1 patch candidate');
    await wrapper.get('[data-test="fleet-snooze-duration"]').setValue('date');
    expect(
      (wrapper.get('[data-test="fleet-bulk-snooze"]').element as HTMLButtonElement).disabled,
    ).toBe(true);
    await wrapper.get('[data-test="fleet-snooze-date"]').setValue('2099-04-14');
    await wrapper.get('[data-test="fleet-bulk-snooze"]').trigger('click');
    mockUpdateContainerPolicy.mockRejectedValueOnce(new Error('gone'));
    await useConfirmDialog().accept();
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toContain('Snoozed: 0. Failed: 1.');
    expect(wrapper.get('[role="status"]').classes()).toContain('dd-text-warning');
    await wrapper.get('[data-test="fleet-snooze-duration"]').setValue('1');
    await wrapper.get('[data-test="fleet-bulk-snooze"]').trigger('click');
    await useConfirmDialog().accept();
    await flushPromises();
    expect(mockUpdateContainerPolicy).toHaveBeenLastCalledWith('patch', 'snooze', { days: 1 });
    expect(wrapper.get('[role="status"]').classes()).toContain('dd-text-muted');
  });

  it('exposes the live action scope before display ghosts and honors directed ids', async () => {
    const first = makeContainer({
      id: 'first',
      name: 'first',
      newTag: '1.0.1',
      updateKind: 'patch',
    });
    const second = makeContainer({ id: 'second', name: 'second' });
    const wrapper = await mountContainersView([first, second]);
    const vm = wrapper.vm as any;
    mockFilteredContainers.value = [first];
    vm.actionPending = new Map([['gone', makeContainer({ id: 'gone', name: 'gone' })]]);
    expect(vm.liveActionContainers?.map((row: Container) => row.id)).toEqual(['first']);
    expect(vm.displayContainers.map((row: Container) => row.id)).toContain('gone');
    vm.filterContainerIds = new Set(['second', 'missing']);
    expect(vm.liveActionContainers.map((row: Container) => row.id)).toEqual(['second']);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mockStoreOperations.clear();
    useToast().toasts.value = [];
    vi.mocked(getAgents).mockResolvedValue([]);
    vi.mocked(getSecurityRuntime).mockResolvedValue({ sbom: { enabled: true } });
    vi.mocked(getAllWatchers).mockResolvedValue([]);
    mockRouterReplace.mockResolvedValue(undefined);
    mockContainerActionsEnabled.value = true;
    mockIsMobile.value = false;
    mockWindowNarrow.value = false;
    mockWindowWidth.value = 1440;
    mockDetailPanelOpen.value = false;
    mockPanelSize.value = 'sm';
    mockGetContainerGroups.mockResolvedValue([]);
    mockGetContainerUpdateOperations.mockResolvedValue([]);
    mockGetContainerVulnerabilities.mockResolvedValue({
      status: 'not-scanned',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
      vulnerabilities: [],
    });
    mockGetContainerSbom.mockResolvedValue({ format: 'spdx-json', document: {} });
    mockScanContainer.mockResolvedValue({});
    mockUpdateContainerPolicy.mockResolvedValue({});
    mockApiUpdateBulk.mockImplementation(async (containerIds: string[]) => ({
      message: 'Container update requests processed',
      accepted: containerIds.map((containerId) => ({
        containerId,
        containerName: containerId,
        operationId: `op-${containerId}`,
      })),
      rejected: [],
    }));
    mockFilteredContainers.value = [];
    mockActiveFilterCount.value = 0;
    mockFilterSearch.value = '';
    mockFilterStatus.value = 'all';
    mockFilterRegistry.value = 'all';
    mockFilterBouncer.value = 'all';
    mockFilterServer.value = 'all';
    mockFilterKinds.value = [];
    mockFilterHidePinned.value = false;
    mockContainerScrollBlocked.value = false;
    mockContainerAutoFetchInterval.value = 0;
    mockDetailPanelStorageRead.mockReturnValue(null);
    mockRoute.name = 'containers';
    mockRoute.path = '/containers';
    mockRoute.params = {};
    mockRoute.query = {};
    localStorage.clear();
    sessionStorage.clear();
    const { resetPreferences } = await import('@/preferences/store');
    resetPreferences();
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      const wrapper = mountedWrappers.pop();
      wrapper?.unmount();
    }
    useToast().toasts.value = [];
  });

  describe('lifecycle help localization', () => {
    afterEach(() => setI18nLocale('en'));

    it.each([
      { locale: 'fr', description: 'Nom du conteneur', fullPage: false },
      { locale: 'fr', description: 'Nom du conteneur', fullPage: true },
      { locale: 'ar', description: 'اسم الحاوية', fullPage: false },
      { locale: 'ar', description: 'اسم الحاوية', fullPage: true },
    ] as const)(
      'updates open $locale detail help (fullPage=$fullPage)',
      async ({ locale, description, fullPage }) => {
        setI18nLocale('en');
        const container = makeContainer();
        const wrapper = await mountContainersView([container]);
        mockSelectedContainer.value = container;
        mockDetailPanelOpen.value = true;
        mockContainerFullPage.value = fullPage;
        await flushPromises();
        const helpRow = () =>
          wrapper.findAll('span').find((span) => span.text() === 'DD_CONTAINER_NAME')?.element
            .parentElement;
        expect(helpRow()?.textContent).toContain('Container name');
        const fetches = mockGetAllContainers.mock.calls.length;

        setI18nLocale(locale);
        await flushPromises();

        expect(helpRow()?.textContent).toContain(description);
        expect(helpRow()?.textContent).not.toContain('Container name');
        expect(mockGetAllContainers).toHaveBeenCalledTimes(fetches);
      },
    );
  });

  describe('runtime origin localization', () => {
    afterEach(() => setI18nLocale('en'));

    it.each([
      { locale: 'fr', explicit: 'Explicite', inherited: 'Hérité', fullPage: false },
      { locale: 'fr', explicit: 'Explicite', inherited: 'Hérité', fullPage: true },
      { locale: 'ar', explicit: 'صريح', inherited: 'موروث', fullPage: false },
      { locale: 'ar', explicit: 'صريح', inherited: 'موروث', fullPage: true },
    ] as const)(
      'updates open $locale origin badges (fullPage=$fullPage)',
      async ({ locale, explicit, inherited, fullPage }) => {
        setI18nLocale('en');
        const container = makeContainer();
        const wrapper = await mountContainersView(
          [container],
          [
            {
              id: container.id,
              name: container.name,
              labels: {
                'dd.runtime.entrypoint.origin': 'explicit',
                'dd.runtime.cmd.origin': 'inherited',
              },
            },
          ],
        );
        mockSelectedContainer.value = container;
        mockDetailPanelOpen.value = true;
        mockContainerFullPage.value = fullPage;
        mockActiveDetailTab.value = 'overview';
        await flushPromises();
        const badges = () => wrapper.findAll('.badge').map((badge) => badge.text());
        expect(badges()).toEqual(expect.arrayContaining(['Explicit', 'Inherited']));
        const fetches = mockGetAllContainers.mock.calls.length;

        setI18nLocale(locale);
        await flushPromises();

        expect(badges()).toEqual(expect.arrayContaining([explicit, inherited]));
        expect(badges()).not.toEqual(expect.arrayContaining(['Explicit', 'Inherited']));
        expect(mockGetAllContainers).toHaveBeenCalledTimes(fetches);
      },
    );
  });

  describe('loading containers', () => {
    it('reconciles persisted fleet grouping before loading stack groups', async () => {
      const { preferences } = await import('@/preferences/store');
      preferences.containers.groupByStack = true;
      preferences.containers.fleet.groupBy = 'agent';
      const wrapper = await mountContainersView([makeContainer({ agent: 'edge' })]);
      const vm = wrapper.vm as any;
      expect(vm.groupByStack).toBe(false);
      expect(vm.fleet.groupBy.value).toBe('agent');
      expect(mockGetContainerGroups).not.toHaveBeenCalled();
      expect(vm.renderGroups[0].name).toBe('edge');
    });

    it('keeps an explicit stack route ahead of a persisted fleet grouping', async () => {
      const { preferences } = await import('@/preferences/store');
      preferences.containers.fleet.groupBy = 'agent';
      mockRoute.query = { groupByStack: 'true' };
      const wrapper = await mountContainersView();
      const vm = wrapper.vm as any;
      expect(vm.groupByStack).toBe(true);
      expect(vm.fleet.groupBy.value).toBe('none');
    });

    it('clears fleet filters for an external search navigation', async () => {
      const { preferences } = await import('@/preferences/store');
      preferences.containers.fleet.agent = JSON.stringify(['agent', 'edge']);
      mockRoute.query = { q: 'nginx' };
      const wrapper = await mountContainersView([makeContainer()]);
      expect((wrapper.vm as any).fleet.agent.value).toBe('all');
    });

    it('projects sorted fleet groups through the existing renderGroups model', async () => {
      const rows = [
        makeContainer({ id: 'z', name: 'zebra', agent: 'edge' }),
        makeContainer({ id: 'a', name: 'alpha', agent: 'edge' }),
        makeContainer({ id: 'b', name: 'beta' }),
      ];
      const wrapper = await mountContainersView(rows);
      const vm = wrapper.vm as any;
      vm.fleet.groupBy.value = 'agent';
      await flushPromises();
      expect(vm.renderGroups).toHaveLength(2);
      const edge = vm.renderGroups.find((group: any) => group.name === 'edge');
      expect(edge.containers.map((row: Container) => row.id)).toEqual(['a', 'z']);
      expect(edge.containerCount).toBe(2);
      vm.containerSortAsc = false;
      await flushPromises();
      expect(
        vm.renderGroups
          .find((group: any) => group.name === 'edge')
          .containers.map((row: Container) => row.id),
      ).toEqual(['z', 'a']);
    });

    it('renders fleet groups and switches back to the existing stack grouping', async () => {
      const wrapper = await mountContainersView();
      const vm = wrapper.vm as any;
      expect(vm.fleet).toBeDefined();
      vm.fleet.groupBy.value = 'agent';
      await flushPromises();
      expect(vm.groupByStack).toBe(false);
      vm.groupByStack = true;
      await flushPromises();
      expect(vm.fleet.groupBy.value).toBe('none');
      vm.fleet.groupBy.value = 'registry';
      await flushPromises();
      expect(vm.groupByStack).toBe(false);
    });
    it('calls getAllContainers on mount', async () => {
      await mountContainersView([]);
      expect(mockGetAllContainers).toHaveBeenCalledOnce();
    });

    it('passes mapped containers to filteredContainers', async () => {
      const containers = [makeContainer(), makeContainer({ id: 'c2', name: 'redis' })];
      await mountContainersView(containers);
      expect(mockFilteredContainers.value).toHaveLength(2);
    });

    it('falls back to API container name when displayName is missing', async () => {
      const containers = [makeContainer({ id: 'c1', name: 'nginx' })];
      const wrapper = await mountContainersView(containers, [{ id: 'c1', name: 'nginx' }]);
      const vm = wrapper.vm as any;

      vm.selectedContainer = containers[0];
      expect(vm.selectedContainerId).toBe('c1');
    });

    it('keeps duplicate display-name aliases out of id and meta lookup maps', async () => {
      const datavaultNode = makeContainer({
        id: 'c1',
        name: 'tdarr_node',
        server: 'Datavault',
      });
      const tmvaultNode = makeContainer({
        id: 'c2',
        name: 'tdarr_node',
        server: 'Tmvault',
      });
      const wrapper = await mountContainersView([datavaultNode, tmvaultNode]);
      const vm = wrapper.vm as any;

      expect(vm.containerIdMap.c1).toBe('c1');
      expect(vm.containerIdMap.c2).toBe('c2');
      expect(vm.containerIdMap.tdarr_node).toBeUndefined();
      expect(vm.containerMetaMap.c1).toMatchObject({ id: 'c1', name: 'tdarr_node' });
      expect(vm.containerMetaMap.c2).toMatchObject({ id: 'c2', name: 'tdarr_node' });
      expect(vm.containerMetaMap.tdarr_node).toBeUndefined();
    });

    it('caches host filter options from the committed container list', async () => {
      const datavaultNode = makeContainer({
        id: 'c1',
        name: 'tdarr_node',
        server: 'Datavault',
      });
      const tmvaultNode = makeContainer({
        id: 'c2',
        name: 'worker',
        server: 'Tmvault',
      });
      const wrapper = await mountContainersView([datavaultNode, tmvaultNode]);
      const vm = wrapper.vm as any;

      expect(vm.serverNames).toEqual(['Datavault', 'Tmvault']);
    });

    describe('identical-list dedup optimisation', () => {
      it.each([
        { labels: { team: 'new' } },
        { agent: 'Local' },
        { registryUrl: 'https://other.example' },
        { registryName: 'quay' },
        { tagPrecision: 'specific' as const },
        { imageTagSemver: true },
        { isDigestPinned: true },
        { securitySummary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 1 } },
        { updateSecuritySummary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 0 } },
        {
          securityDelta: {
            fixed: 0,
            new: 1,
            unchanged: 0,
            newCritical: 1,
            newHigh: 0,
            fixedCritical: 0,
            fixedHigh: 0,
          },
        },
        {
          updateEligibility: {
            eligible: false,
            blockers: [
              {
                reason: 'security-scan-blocked' as const,
                message: 'blocked',
                actionable: false,
              },
            ],
            evaluatedAt: '2026-05-01T00:00:00.000Z',
          },
        },
        { icon: 'sh:other' },
        { labelOwnedSources: { displayName: 'label' as const } },
        { triggerInclude: 'slack.ops' },
        { triggerExclude: 'smtp.mail' },
        { newDigest: 'sha256:abc' },
        { securityScanLastFailureAt: '2026-05-01T00:00:00.000Z' },
        {
          releaseNotes: {
            title: 'v2',
            body: 'notes',
            url: 'https://example.test/v2',
            publishedAt: '2026-05-01T00:00:00.000Z',
            provider: 'github',
          },
        },
      ])('refreshes fleet dimensions when only %j changes', async (patch) => {
        const container = makeContainer({ labels: { team: 'old' } });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;
        const changed = { ...container, ...patch };
        mockGetAllContainers.mockResolvedValue([changed]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        vi.mocked(mapApiContainers).mockReturnValue([changed]);
        await vm.loadContainers();
        expect(vm.containers[0]).toMatchObject(patch);
      });

      it('does not reassign containers.value when a reload returns identical data', async () => {
        const container = makeContainer({ id: 'c1', name: 'nginx', status: 'running' });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;

        const firstRef = vm.containers;

        // Simulate a second loadContainers call returning identical data
        const identicalContainer = { ...container };
        mockGetAllContainers.mockResolvedValue([
          { ...identicalContainer, displayName: identicalContainer.name },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([identicalContainer]);

        await vm.loadContainers();
        await flushPromises();

        // The containers array reference must be the same object (no reassignment occurred)
        expect(vm.containers).toBe(firstRef);
      });

      it('refreshes raw policy metadata without reassigning an identical mapped list', async () => {
        const container = makeContainer({ id: 'c1', name: 'nginx', status: 'running' });
        const wrapper = await mountContainersView(
          [container],
          [
            {
              ...container,
              displayName: container.name,
              updatePolicy: { maturityMode: 'mature' },
              updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
              updatePolicyOverrides: {},
              updatePolicySources: { maturityMode: 'env' },
            },
          ],
        );
        const vm = wrapper.vm as any;
        const firstRef = vm.containers;

        mockGetAllContainers.mockResolvedValue([
          {
            ...container,
            displayName: container.name,
            updatePolicy: { maturityMode: 'all' },
            updatePolicyDeclarative: { env: { maturityMode: 'mature' }, label: {} },
            updatePolicyOverrides: { maturityMode: 'all' },
            updatePolicySources: { maturityMode: 'override' },
          },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([{ ...container }]);

        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers).toBe(firstRef);
        expect(vm.containerMetaMap.c1).toMatchObject({
          updatePolicyOverrides: { maturityMode: 'all' },
          updatePolicySources: { maturityMode: 'override' },
        });
      });

      it('refreshes raw policy metadata when only the group policy snapshot changes', async () => {
        const container = makeContainer({ id: 'c1', name: 'nginx', status: 'running' });
        const wrapper = await mountContainersView(
          [container],
          [{ ...container, displayName: container.name }],
        );
        const vm = wrapper.vm as any;
        const firstRef = vm.containers;
        const groupPolicy = {
          id: 'p1',
          group: 'payments',
          revision: 1,
          updatePolicy: { maturityMode: 'mature' },
          actions: {},
        };

        mockGetAllContainers.mockResolvedValue([
          { ...container, displayName: container.name, groupPolicy },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([{ ...container }]);

        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers).toBe(firstRef);
        expect(vm.containerMetaMap.c1).toMatchObject({ groupPolicy });
      });

      it('reassigns containers.value when a field changes', async () => {
        const container = makeContainer({ id: 'c1', name: 'nginx', status: 'running' });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;

        const firstRef = vm.containers;

        // New data with a changed field (newTag appeared)
        const updatedContainer = { ...container, newTag: '2.0.0', updateKind: 'major' as const };
        mockGetAllContainers.mockResolvedValue([
          { ...updatedContainer, displayName: updatedContainer.name },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([updatedContainer]);

        await vm.loadContainers();
        await flushPromises();

        // The containers array reference must be a new object (reassignment occurred)
        expect(vm.containers).not.toBe(firstRef);
        expect(vm.containers[0].newTag).toBe('2.0.0');
      });

      it('reassigns containers.value when only nested fields change', async () => {
        const container = makeContainer({ id: 'c1', name: 'nginx', registryError: 'timeout' });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;

        const firstRef = vm.containers;

        const updatedContainer = makeContainer({ ...container, registryError: 'unauthorized' });
        mockGetAllContainers.mockResolvedValue([
          { ...updatedContainer, displayName: updatedContainer.name },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([updatedContainer]);

        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers).not.toBe(firstRef);
        expect(vm.containers[0].registryError).toBe('unauthorized');
      });

      it('keeps containers.value when only the operation metadata changes', async () => {
        // Operation state is read from the operations store, so it no longer
        // takes part in the row fingerprint.
        const container = makeContainer({
          id: 'c1',
          name: 'nginx',
          updateOperation: {
            id: 'op-1',
            status: 'queued',
            phase: 'queued',
            updatedAt: '2026-04-20T12:00:00.000Z',
          },
        });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;

        const firstRef = vm.containers;
        const updatedContainer = makeContainer({
          ...container,
          updateOperation: {
            ...container.updateOperation!,
            batchId: 'batch-1',
            queuePosition: 2,
            queueTotal: 4,
          },
        });
        mockGetAllContainers.mockResolvedValue([
          { ...updatedContainer, displayName: updatedContainer.name },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([updatedContainer]);

        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers).toBe(firstRef);
      });

      it('keeps an active update operation in the store when a reload omits operation metadata', async () => {
        const activeOperation = {
          id: 'op-1',
          status: 'in-progress' as const,
          phase: 'pulling' as const,
          updatedAt: '2026-04-20T12:00:00.000Z',
          batchId: 'batch-1',
          queuePosition: 2,
          queueTotal: 4,
        };
        const container = makeContainer({
          id: 'c1',
          name: 'nginx',
          currentTag: '1.0.0',
          updateOperation: activeOperation,
        });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;

        const { updateOperation: _carried, ...containerRow } = container;
        const updatedContainer = makeContainer({
          ...containerRow,
          currentTag: '1.0.1',
        });
        mockGetAllContainers.mockResolvedValue([
          { ...updatedContainer, displayName: updatedContainer.name },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([updatedContainer]);

        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers[0].currentTag).toBe('1.0.1');
        // The store still reports the operation; the reloaded row carries none.
        expect(vm.containers[0]).not.toHaveProperty('updateOperation');
        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(true);
      });

      it('reassigns containers.value when container count changes', async () => {
        const container = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;

        const firstRef = vm.containers;

        // New data with an extra container
        const redis = makeContainer({ id: 'c2', name: 'redis' });
        mockGetAllContainers.mockResolvedValue([
          { ...container, displayName: container.name },
          { ...redis, displayName: redis.name },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([container, redis]);

        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers).not.toBe(firstRef);
        expect(vm.containers).toHaveLength(2);
      });

      it('reassigns containers.value when container order changes', async () => {
        const nginx = makeContainer({ id: 'c1', name: 'nginx' });
        const redis = makeContainer({ id: 'c2', name: 'redis' });
        const wrapper = await mountContainersView([nginx, redis]);
        const vm = wrapper.vm as any;

        const firstRef = vm.containers;

        // Same containers, reversed order
        mockGetAllContainers.mockResolvedValue([
          { ...redis, displayName: redis.name },
          { ...nginx, displayName: nginx.name },
        ]);
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([redis, nginx]);

        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers).not.toBe(firstRef);
        expect(vm.containers[0].id).toBe('c2');
      });
    });
  });

  it('saves and applies search chips while retaining the view, sort and unrelated query values', async () => {
    mockRoute.query = {
      view: 'network',
      sharedNetworks: 'true',
      q: 'nginx',
      filterKind: 'minor,patch',
      filterStatus: 'running',
      filterNetwork: 'frontend',
      filterNetworkScope: '["edge","primary"]',
      filterLabel: '"com.example=team"=a+b',
      sort: 'status-desc',
      unrelated: 'keep',
    };
    const wrapper = await mountContainersView();
    const vm = wrapper.vm as any;
    vm.fleet.agent.value = '["agent","edge"]';
    vm.fleet.tagType.value = 'digest';
    mockFilterHidePinned.value = true;
    const search = wrapper.get('[data-test="saved-container-searches"]');
    await search.trigger('click');
    await wrapper.get('[data-test="container-search-name"]').setValue('Media updates');
    await wrapper.get('form:has([data-test="container-search-name"])').trigger('submit');
    await flushPromises();
    expect(JSON.parse(localStorage.getItem('dd-containers-saved-searches-v1')!)[0].name).toBe(
      'Media updates',
    );
    mockRoute.query = {
      view: 'network',
      sharedNetworks: 'true',
      containerIds: 'direct-link',
      sort: 'status-desc',
      unrelated: 'keep',
      q: 'other',
      filterRegistry: 'ghcr',
    };
    await flushPromises();
    await wrapper.get('[data-test="apply-container-search"]').trigger('click');
    await flushPromises();
    expect(mockFilterSearch.value).toBe('nginx');
    expect(mockFilterKinds.value).toEqual(['minor', 'patch']);
    expect(mockFilterHidePinned.value).toBe(true);
    expect(mockFilterRegistry.value).toBe('all');
    expect(vm.fleet.agent.value).toBe('["agent","edge"]');
    expect(vm.fleet.tagType.value).toBe('digest');
    expect(vm.filterContainerIds.size).toBe(0);
    expect(mockRouterReplace).toHaveBeenLastCalledWith({
      query: {
        view: 'network',
        sharedNetworks: 'true',
        q: 'nginx',
        filterKind: 'minor,patch',
        filterStatus: 'running',
        filterNetwork: 'frontend',
        filterNetworkScope: '["edge","primary"]',
        filterLabel: '"com.example=team"=a+b',
        sort: 'status-desc',
        unrelated: 'keep',
      },
    });
    expect(wrapper.get('input[role="combobox"]').element).toHaveProperty('value', 'nginx');
  });

  describe('route query filters', () => {
    describe('shareable label grouping', () => {
      it('opens an exact label deep link ahead of a saved stack preference', async () => {
        const { preferences } = await import('@/preferences/store');
        preferences.containers.groupByStack = true;
        mockRoute.query = { 'group-by-label': 'com.example.team' };
        const wrapper = await mountContainersView([
          makeContainer({ labels: { 'com.example.team': 'operations' } }),
        ]);
        const vm = wrapper.vm as any;
        expect(vm.fleet.groupBy.value).toBe('label');
        expect(vm.fleet.groupLabel.value).toBe('com.example.team');
        expect(vm.groupByStack).toBe(false);
        expect(vm.renderGroups[0].name).toBe('operations');
      });

      it('follows label navigation and clears URL-driven grouping when removed', async () => {
        mockRoute.query = reactive<Record<string, unknown>>({ 'group-by-label': 'team' });
        const wrapper = await mountContainersView();
        const vm = wrapper.vm as any;
        mockRoute.query['group-by-label'] = ['environment', 'ignored'];
        await flushPromises();
        expect(vm.fleet.groupBy.value).toBe('label');
        expect(vm.fleet.groupLabel.value).toBe('environment');
        delete mockRoute.query['group-by-label'];
        await flushPromises();
        expect(vm.fleet.groupBy.value).toBe('none');
        expect(vm.fleet.groupLabel.value).toBe('');
      });

      it('preserves saved label grouping on a fresh plain URL', async () => {
        const { preferences } = await import('@/preferences/store');
        preferences.containers.fleet.groupBy = 'label';
        preferences.containers.fleet.groupLabel = 'saved';
        const wrapper = await mountContainersView();
        expect((wrapper.vm as any).fleet.groupLabel.value).toBe('saved');
        expect((wrapper.vm as any).fleet.groupBy.value).toBe('label');
      });

      it.each([{ value: '' }, { value: null }, { value: [] }, { value: [''] }])(
        'clears label grouping for an empty query value $value',
        async ({ value }) => {
          const { preferences } = await import('@/preferences/store');
          preferences.containers.fleet.groupBy = 'label';
          preferences.containers.fleet.groupLabel = 'saved';
          mockRoute.query = { 'group-by-label': value };
          const wrapper = await mountContainersView();
          expect((wrapper.vm as any).fleet.groupBy.value).toBe('none');
          expect((wrapper.vm as any).fleet.groupLabel.value).toBe('');
        },
      );

      it.each(['true', '1'])(
        'gives explicit stack grouping %s precedence over a label link',
        async (value) => {
          mockRoute.query = { groupByStack: value, 'group-by-label': 'team' };
          const wrapper = await mountContainersView();
          expect((wrapper.vm as any).groupByStack).toBe(true);
          expect((wrapper.vm as any).fleet.groupBy.value).toBe('none');
        },
      );

      it('leaves a different saved fleet dimension selected for an empty label parameter', async () => {
        const { preferences } = await import('@/preferences/store');
        preferences.containers.fleet.groupBy = 'agent';
        mockRoute.query = { 'group-by-label': '' };
        const wrapper = await mountContainersView();
        expect((wrapper.vm as any).fleet.groupBy.value).toBe('agent');
      });

      it('updates the URL from label controls, preserving unrelated fields and router encoding', async () => {
        const { parseQuery, stringifyQuery } =
          await vi.importActual<typeof import('vue-router')>('vue-router');
        const label = 'com.example/team + café&role=ops%';
        mockRoute.query = { unrelated: 'keep', sort: 'status-desc' };
        const wrapper = await mountContainersView();
        await wrapper.get('[data-test="fleet-group-by"]').setValue('label');
        await wrapper.get('[data-test="fleet-group-label"]').setValue(label);
        await flushPromises();
        const query = mockRouterReplace.mock.calls.at(-1)?.[0].query;
        expect(query).toEqual({ unrelated: 'keep', sort: 'status-desc', 'group-by-label': label });
        expect(parseQuery(stringifyQuery(query))['group-by-label']).toBe(label);
        mockRoute.query = query;
        await wrapper.get('[data-test="fleet-group-by"]').setValue('agent');
        await flushPromises();
        expect(mockRouterReplace.mock.calls.at(-1)?.[0].query).toEqual({
          unrelated: 'keep',
          sort: 'status-desc',
        });
      });

      it('keeps control changes when router replacements feed back into the mounted view', async () => {
        const { createRouter, createMemoryHistory } =
          await vi.importActual<typeof import('vue-router')>('vue-router');
        const router = createRouter({
          history: createMemoryHistory(),
          routes: [{ path: '/containers', component: defineComponent({ template: '<div />' }) }],
        });
        await router.push('/containers?unrelated=keep&group-by-label=team');
        mockRoute.query = reactive({ ...router.currentRoute.value.query });
        router.afterEach((to) => {
          for (const key of Object.keys(mockRoute.query)) delete mockRoute.query[key];
          Object.assign(mockRoute.query, to.query);
        });
        mockRouterReplace.mockImplementation((location) => router.replace(location));
        const wrapper = await mountContainersView();
        const label = 'com.example/team + café&role=ops%';
        await wrapper.get('[data-test="fleet-group-label"]').setValue(label);
        await flushPromises();
        expect(router.currentRoute.value.query['group-by-label']).toBe(label);
        expect((wrapper.vm as any).fleet.groupLabel.value).toBe(label);
        await wrapper.get('[data-test="fleet-group-by"]').setValue('agent');
        await flushPromises();
        expect(router.currentRoute.value.query).toEqual({ unrelated: 'keep' });
        expect((wrapper.vm as any).fleet.groupBy.value).toBe('agent');
        await router.push('/containers?group-by-label=environment');
        await flushPromises();
        expect((wrapper.vm as any).fleet.groupLabel.value).toBe('environment');
        await router.push('/containers');
        await flushPromises();
        expect((wrapper.vm as any).fleet.groupBy.value).toBe('none');
        expect(mockRouterReplace.mock.calls.length).toBeLessThan(6);
      });

      it('removes the label URL when the label input is cleared or stack grouping is enabled', async () => {
        mockRoute.query = { 'group-by-label': 'team', unrelated: 'keep' };
        const wrapper = await mountContainersView();
        const vm = wrapper.vm as any;
        vm.fleet.groupBy.value = 'label';
        vm.fleet.groupLabel.value = '';
        await flushPromises();
        expect(mockRouterReplace.mock.calls.at(-1)?.[0].query).toEqual({ unrelated: 'keep' });
        vm.fleet.groupLabel.value = 'team';
        vm.groupByStack = true;
        await flushPromises();
        expect(mockRouterReplace.mock.calls.at(-1)?.[0].query).toEqual({
          unrelated: 'keep',
          groupByStack: 'true',
        });
      });

      it('clears label grouping and its saved preference when an input removal feeds back through the real router', async () => {
        const { createRouter, createMemoryHistory } =
          await vi.importActual<typeof import('vue-router')>('vue-router');
        const { preferences } = await import('@/preferences/store');
        const router = createRouter({
          history: createMemoryHistory(),
          routes: [{ path: '/containers', component: defineComponent({ template: '<div />' }) }],
        });
        await router.push('/containers?unrelated=keep&sort=status-desc&group-by-label=team');
        mockRoute.query = reactive({ ...router.currentRoute.value.query });
        router.afterEach((to) => {
          for (const key of Object.keys(mockRoute.query)) delete mockRoute.query[key];
          Object.assign(mockRoute.query, to.query);
        });
        mockRouterReplace.mockImplementation((location) => router.replace(location));
        const wrapper = await mountContainersView();
        await wrapper.get('[data-test="fleet-group-label"]').setValue('');
        await flushPromises();
        expect(router.currentRoute.value.query).toEqual({ unrelated: 'keep', sort: 'status-desc' });
        expect((wrapper.vm as any).fleet.groupBy.value).toBe('none');
        expect(preferences.containers.fleet.groupBy).toBe('none');
        expect(preferences.containers.fleet.groupLabel).toBe('');
        expect((wrapper.vm as any).groupByStack).toBe(false);
        expect(mockRouterReplace).toHaveBeenCalledTimes(1);
        await wrapper.get('[data-test="fleet-group-by"]').setValue('label');
        await flushPromises();
        expect((wrapper.vm as any).fleet.groupBy.value).toBe('label');
        await wrapper.get('[data-test="fleet-group-label"]').setValue('environment');
        await flushPromises();
        expect(router.currentRoute.value.query['group-by-label']).toBe('environment');
      });
    });

    it('applies search query from route query', async () => {
      mockRoute.query = { q: 'nginx' };
      await mountContainersView([makeContainer()]);
      expect(mockFilterSearch.value).toBe('nginx');
    });

    it('applies search query from array route query', async () => {
      mockRoute.query = { q: ['redis'] };
      await mountContainersView([makeContainer()]);
      expect(mockFilterSearch.value).toBe('redis');
    });

    it('applies filterKind from route query', async () => {
      mockRoute.query = { filterKind: 'any' };
      await mountContainersView([makeContainer({ newTag: '2.0.0', updateKind: 'major' })]);
      expect(mockFilterKinds.value).toEqual(['any']);
    });

    it('applies version filterKind from route query', async () => {
      mockRoute.query = { filterKind: 'version' };
      await mountContainersView([makeContainer({ newTag: '2.0.0', updateKind: 'major' })]);
      expect(mockFilterKinds.value).toEqual(['version']);
    });

    it('applies filterKind from array route query', async () => {
      mockRoute.query = { filterKind: ['major'] };
      await mountContainersView([makeContainer({ newTag: '2.0.0', updateKind: 'major' })]);
      expect(mockFilterKinds.value).toEqual(['major']);
    });

    it('applies a comma-separated filterKind list from the route query', async () => {
      mockRoute.query = { filterKind: 'patch,minor,patch' };
      await mountContainersView([makeContainer()]);
      expect(mockFilterKinds.value).toEqual(['patch', 'minor']);
    });

    it('accepts the blocked kind from the route query', async () => {
      mockRoute.query = { filterKind: 'blocked' };
      await mountContainersView([makeContainer()]);
      expect(mockFilterKinds.value).toEqual(['blocked']);
    });

    it('drops invalid entries from a filterKind list', async () => {
      mockRoute.query = { filterKind: 'major, bogus ,all,minor' };
      await mountContainersView([makeContainer()]);
      expect(mockFilterKinds.value).toEqual(['major', 'minor']);
    });

    it('falls back to no kind selection for an invalid filterKind query', async () => {
      mockRoute.query = { filterKind: 'invalid-value' };
      await mountContainersView([makeContainer()]);
      expect(mockFilterKinds.value).toEqual([]);
    });

    it('treats filterKind=all and an empty filterKind as no selection', async () => {
      mockRoute.query = { filterKind: 'all' };
      await mountContainersView([makeContainer()], undefined, { initialFilterKinds: ['major'] });
      expect(mockFilterKinds.value).toEqual([]);

      mockRoute.query = { filterKind: '' };
      await mountContainersView([makeContainer()], undefined, { initialFilterKinds: ['major'] });
      expect(mockFilterKinds.value).toEqual([]);
    });

    it('replaces a persisted kind with a different single kind from the route', async () => {
      mockRoute.query = { filterKind: 'minor' };
      await mountContainersView([makeContainer()], undefined, { initialFilterKinds: ['major'] });
      expect(mockFilterKinds.value).toEqual(['minor']);
    });

    it('keeps persisted filterKinds when query omits filterKind', async () => {
      mockRoute.query = {};
      await mountContainersView([makeContainer()], undefined, { initialFilterKinds: ['major'] });
      expect(mockFilterKinds.value).toEqual(['major']);
    });

    it('applies sort from route query', async () => {
      mockRoute.query = { sort: 'status-desc' };
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      expect(vm.containerSortKey).toBe('status');
      expect(vm.containerSortAsc).toBe(false);
    });

    it('applies image-age sort aliases from route query', async () => {
      mockRoute.query = { sort: 'oldest-first' };
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      expect(vm.containerSortKey).toBe('imageAge');
      expect(vm.containerSortAsc).toBe(true);
    });

    it('clears dropdown filters when navigating with a search query', async () => {
      mockRoute.query = { q: 'nginx' };
      mockFilterStatus.value = 'running';
      mockFilterRegistry.value = 'dockerhub';
      mockFilterBouncer.value = 'safe';
      mockFilterServer.value = 'Local';
      mockFilterKinds.value = ['any'];
      await mountContainersView([makeContainer()]);
      expect(mockFilterStatus.value).toBe('all');
      expect(mockFilterRegistry.value).toBe('all');
      expect(mockFilterBouncer.value).toBe('all');
      expect(mockFilterServer.value).toBe('all');
      expect(mockFilterKinds.value).toEqual([]);
    });

    it('syncs filter/sort state to URL query params', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      mockFilterSearch.value = 'nginx';
      mockFilterStatus.value = 'running';
      mockFilterRegistry.value = 'dockerhub';
      mockFilterBouncer.value = 'safe';
      mockFilterServer.value = 'Local';
      mockFilterKinds.value = ['major'];
      vm.groupByStack = true;
      vm.containerSortKey = 'status';
      vm.containerSortAsc = false;
      await flushPromises();

      expect(mockRouterReplace).toHaveBeenCalled();
      const lastCall = mockRouterReplace.mock.calls.at(-1)?.[0];
      expect(lastCall).toEqual({
        query: expect.objectContaining({
          q: 'nginx',
          filterStatus: 'running',
          filterRegistry: 'dockerhub',
          filterBouncer: 'safe',
          filterServer: 'Local',
          filterKind: 'major',
          groupByStack: 'true',
          sort: 'status-desc',
        }),
      });
    });

    it('syncs version filterKind to the URL query', async () => {
      await mountContainersView([makeContainer()]);

      mockFilterKinds.value = ['version'];
      await flushPromises();

      const lastCall = mockRouterReplace.mock.calls.at(-1)?.[0];
      expect(lastCall).toEqual({
        query: expect.objectContaining({ filterKind: 'version' }),
      });
    });

    it('syncs several selected kinds to the URL query as a comma-separated list', async () => {
      await mountContainersView([makeContainer()]);

      mockFilterKinds.value = ['patch', 'minor'];
      await flushPromises();

      const lastCall = mockRouterReplace.mock.calls.at(-1)?.[0];
      expect(lastCall).toEqual({
        query: expect.objectContaining({ filterKind: 'patch,minor' }),
      });
    });

    it('omits filterKind from the URL query when no kind is selected', async () => {
      mockRoute.query = { filterKind: 'patch' };
      await mountContainersView([makeContainer()]);
      expect(mockFilterKinds.value).toEqual(['patch']);

      mockFilterKinds.value = [];
      await flushPromises();

      const lastCall = mockRouterReplace.mock.calls.at(-1)?.[0];
      expect(lastCall.query).not.toHaveProperty('filterKind');
    });
  });

  describe('remote property injection guard (CodeQL #556)', () => {
    // JSON.parse creates own data properties (CreateDataProperty), which is the only
    // reliable way to construct an object with a literal "__proto__" key in a test —
    // the `{ __proto__: ... }` object-literal syntax is special-cased by the engine and
    // would silently no-op instead of reproducing what a malicious URL query string
    // parses into.
    function maliciousRouteQuery(): Record<string, unknown> {
      return JSON.parse('{"__proto__":"polluted","normalKey":"kept"}');
    }

    it('normalizeQueryRecord does not let a "__proto__" query key alter Object.prototype', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      const normalized = vm.normalizeQueryRecord(maliciousRouteQuery());

      // The real prototype chain is untouched — no denial-of-service via a poisoned
      // Object.prototype.
      expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
      expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

      // The attacker-controlled key still round-trips as an inert own data property
      // (never as a prototype mutation), and legitimate keys are preserved untouched.
      const protoDescriptor = Object.getOwnPropertyDescriptor(normalized, '__proto__');
      expect(protoDescriptor?.value).toBe('polluted');
      expect(normalized.normalKey).toBe('kept');
    });

    it('does not pollute Object.prototype when syncing a malicious route query to the URL', async () => {
      mockRoute.query = maliciousRouteQuery();
      await mountContainersView([makeContainer()]);

      mockFilterSearch.value = 'nginx';
      await flushPromises();

      expect(mockRouterReplace).toHaveBeenCalled();
      const lastCall = mockRouterReplace.mock.calls.at(-1)?.[0];
      const nextQuery = lastCall?.query as Record<string, unknown>;

      expect(Object.getPrototypeOf(nextQuery)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.hasOwn(nextQuery, '__proto__')).toBe(true);
      expect(nextQuery.normalKey).toBe('kept');
    });
  });

  describe('inline container filters', () => {
    it('shows active filter chips when filters are collapsed', async () => {
      const wrapper = await mountContainersView([
        makeContainer({ newTag: '2.0.0', updateKind: 'major' }),
      ]);

      mockFilterSearch.value = 'grafana';
      mockFilterStatus.value = 'running';
      mockFilterKinds.value = ['any'];
      mockFilterHidePinned.value = true;
      mockActiveFilterCount.value = 3;
      await flushPromises();

      expect(wrapper.get<HTMLInputElement>('input[role="combobox"]').element.value).toBe('grafana');
      expect(wrapper.text()).toContain('Status: Running');
      expect(wrapper.text()).toContain('Kind: Has Update');
      expect(wrapper.text()).toContain('Hidden: Pinned');
    });

    it('caps long active filter chips so they do not widen the bar', async () => {
      const wrapper = await mountContainersView([
        makeContainer({ newTag: '2.0.0', updateKind: 'major' }),
      ]);

      const host = 'host-name-that-should-not-expand-the-filter-bar';
      mockFilterServer.value = host;
      mockActiveFilterCount.value = 1;
      await flushPromises();

      const chip = wrapper.get('[data-test="active-filter-chip"]');
      expect(chip.classes()).toContain('max-w-full');
      expect(chip.get('span.truncate').text()).toContain(host);
      expect(chip.find('[data-test="active-filter-chip-remove"]').exists()).toBe(true);
    });

    it('keeps active filter chips available while the advanced panel is open', async () => {
      const wrapper = await mountContainersView([
        makeContainer({ newTag: '2.0.0', updateKind: 'major' }),
      ]);

      mockFilterStatus.value = 'running';
      mockFilterKinds.value = ['any'];
      mockActiveFilterCount.value = 2;
      await flushPromises();

      expect(wrapper.text()).toContain('Status: Running');
      expect(wrapper.text()).toContain('Kind: Has Update');

      mockShowFilters.value = true;
      await flushPromises();

      expect(wrapper.text()).toContain('Status: Running');
      expect(wrapper.text()).toContain('Kind: Has Update');
    });
  });

  describe('empty state', () => {
    it('shows empty state when no containers match filters', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      mockFilteredContainers.value = [];
      await flushPromises();
      const empty = wrapper.find('.empty-state');
      expect(empty.exists()).toBe(true);
      expect(empty.text()).toContain('No containers match your filters');
    });

    it('says no containers are watched yet when there are none and no filter is on', async () => {
      const wrapper = await mountContainersView([]);
      expect(wrapper.find('.empty-state').text()).toContain('No containers watched yet');
    });
  });

  describe('view mode', () => {
    it('renders the extracted list content section component', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      expect(wrapper.find('[data-test="containers-list-content"]').exists()).toBe(true);
    });

    it('renders the extracted grouped views subsection component', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      expect(wrapper.find('[data-test="containers-grouped-views"]').exists()).toBe(true);
    });

    it('renders the extracted side-detail tab content component when a container is selected', async () => {
      const container = makeContainer();
      const wrapper = await mountContainersView([container]);

      mockSelectedContainer.value = container;
      mockDetailPanelOpen.value = true;
      await flushPromises();

      expect(wrapper.find('[data-test="container-side-tab-content"]').exists()).toBe(true);
    });

    it('renders DataTable by default (table mode)', async () => {
      const containers = [makeContainer()];
      const wrapper = await mountContainersView(containers);
      expect(wrapper.find('.data-table').exists()).toBe(true);
    });

    it('keeps DataTable actions enabled in compact mode', async () => {
      mockWindowNarrow.value = true;
      const wrapper = await mountContainersView([makeContainer()]);
      const dataTable = wrapper.findComponent(childStubs.DataTable as ComponentOptions<any>);
      expect(dataTable.props('showActions')).toBe(true);
    });

    it('treats desktop as non-compact when the detail panel is closed', async () => {
      mockWindowNarrow.value = false;
      mockDetailPanelOpen.value = false;
      mockWindowWidth.value = 1440;
      const wrapper = await mountContainersView([makeContainer()]);
      expect((wrapper.vm as any).isCompact).toBe(false);
    });

    it('goes compact when detail panel is open and effective width < 1024', async () => {
      mockWindowNarrow.value = false;
      mockPanelSize.value = 'lg';
      mockWindowWidth.value = 1500;
      const wrapper = await mountContainersView([makeContainer()]);
      mockDetailPanelOpen.value = true;
      await flushPromises();
      expect((wrapper.vm as any).isCompact).toBe(true);
    });

    it('stays full-width when detail panel is open but effective width >= 1024', async () => {
      mockWindowNarrow.value = false;
      mockPanelSize.value = 'sm';
      mockWindowWidth.value = 1800;
      const wrapper = await mountContainersView([makeContainer()]);
      mockDetailPanelOpen.value = true;
      await flushPromises();
      expect((wrapper.vm as any).isCompact).toBe(false);
    });

    it('shows disabled action controls when container actions are disabled server-side', async () => {
      mockContainerActionsEnabled.value = false;
      const wrapper = await mountContainersView([makeContainer({ newTag: '1.1.0' })]);

      expect(wrapper.text()).toContain('Actions disabled');
      expect(wrapper.findAll('button[disabled]').length).toBeGreaterThan(0);
    });

    it('uses native page scrolling for the containers table so it stretches to viewport bottom', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const dataTable = wrapper.findComponent(childStubs.DataTable as ComponentOptions<any>);
      expect(dataTable.props('virtualScroll')).toBe(false);
      expect(dataTable.props('maxHeight')).toBeUndefined();
      expect(dataTable.props('virtualMaxHeight')).toBeUndefined();
    });

    it('renders DataFilterBar', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      expect(wrapper.find('.data-filter-bar').exists()).toBe(true);
    });

    it('provides containerViewMode to the list content and forwards it to DataTable preferCards', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const dataTable = () => wrapper.findComponent(childStubs.DataTable as ComponentOptions<any>);

      expect(wrapper.find('.data-filter-bar').attributes('data-model-value')).toBe('table');
      expect((wrapper.vm as any).containerViewMode).toBe('table');
      expect(dataTable().props('preferCards')).toBe(false);

      await wrapper.find('[data-test="set-container-view-cards"]').trigger('click');
      await flushPromises();

      expect(wrapper.find('.data-filter-bar').attributes('data-model-value')).toBe('cards');
      expect((wrapper.vm as any).containerViewMode).toBe('cards');
      expect(dataTable().props('preferCards')).toBe(true);

      await wrapper.find('[data-test="set-container-view-table"]').trigger('click');
      await flushPromises();

      expect(wrapper.find('.data-filter-bar').attributes('data-model-value')).toBe('table');
      expect((wrapper.vm as any).containerViewMode).toBe('table');
      expect(dataTable().props('preferCards')).toBe(false);
    });

    it('wires measured card reflow from DataTable into the toolbar and hoisted card sorting', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const dataTable = () => wrapper.findComponent(childStubs.DataTable as ComponentOptions<any>);

      expect(wrapper.find('.data-filter-bar').attributes('data-hide-view-toggle')).toBe('false');
      expect(dataTable().props('hoistCardSort')).toBe(false);
      expect(wrapper.find('[data-test="dd-toolbar-sort-select"]').exists()).toBe(false);

      dataTable().vm.$emit('update:card-reflow-forced', true);
      await flushPromises();

      expect(wrapper.find('.data-filter-bar').attributes('data-hide-view-toggle')).toBe('true');
      expect(dataTable().props('hoistCardSort')).toBe(true);
      expect(wrapper.find('[data-test="dd-toolbar-sort-select"]').exists()).toBe(true);
    });

    it('shows registry error indicator in table rows', async () => {
      const c = makeContainer() as Container & { registryError?: string };
      c.registryError = 'Registry request failed: unauthorized';
      const wrapper = await mountContainersView([c]);

      expect(wrapper.find('.data-table [aria-label="Registry error"]').exists()).toBe(true);
    });

    it('shows no-update reason icon badge in table version cell', async () => {
      const c = makeContainer({ newTag: null }) as Container & { noUpdateReason?: string };
      c.noUpdateReason = 'All tags excluded by policy';
      const wrapper = await mountContainersView([c]);

      const badge = wrapper.find('[data-test="no-update-reason-badge"]');
      expect(badge.exists()).toBe(true);
      expect(badge.attributes('aria-label')).toBe('All tags excluded by policy');
    });

    it('derives active list policy state from updatePolicy metadata', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx', newTag: null, updateKind: null }),
      ];
      const wrapper = await mountContainersView(containers, [
        {
          id: 'c1',
          name: 'nginx',
          displayName: 'nginx',
          updatePolicy: {
            snoozeUntil: '2099-01-01T00:00:00.000Z',
            skipTags: ['2.0.0'],
          },
        },
      ]);
      const vm = wrapper.vm as any;
      expect(vm.getContainerListPolicyState('nginx')).toEqual({
        snoozed: true,
        skipped: true,
        skipCount: 1,
        snoozeUntil: '2099-01-01T00:00:00.000Z',
        maturityBlocked: false,
      });
      expect(wrapper.find('.data-table [aria-label="Snoozed updates"]').exists()).toBe(true);
      expect(wrapper.find('.data-table [aria-label="Skipped updates"]').exists()).toBe(true);
    });
  });

  describe('skipUpdate', () => {
    it('masks newTag after skipUpdate is called', async () => {
      const containers = [makeContainer({ newTag: '2.0.0', updateKind: 'major' })];
      const wrapper = await mountContainersView(containers);

      // Access the internal skippedUpdates set via the component
      const vm = wrapper.vm as any;

      // The displayContainers should initially contain the newTag
      const before = vm.displayContainers;
      expect(before[0].newTag).toBe('2.0.0');

      // Call skipUpdate
      vm.skipUpdate('nginx');

      await flushPromises();

      const after = vm.displayContainers;
      expect(after[0].newTag).toBeUndefined();
      expect(after[0].updateKind).toBeUndefined();
    });
  });

  describe('advanced policy controls', () => {
    it('removes one skipped tag via remove-skip policy action', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0', updateKind: 'major' }),
      ];
      const wrapper = await mountContainersView(containers, [
        {
          id: 'c1',
          name: 'nginx',
          displayName: 'nginx',
          updatePolicy: { skipTags: ['2.0.0', '3.0.0'] },
        },
      ]);
      const vm = wrapper.vm as any;
      mockSelectedContainer.value = containers[0];
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'actions';
      mockUpdateContainerPolicy.mockResolvedValue({ updated: true });

      await vm.removeSkipTagSelected('2.0.0');
      await flushPromises();

      expect(mockUpdateContainerPolicy).toHaveBeenCalledWith('c1', 'remove-skip', {
        kind: 'tag',
        value: '2.0.0',
      });
    });

    it('removes one skipped digest via remove-skip policy action', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0', updateKind: 'major' }),
      ];
      const wrapper = await mountContainersView(containers, [
        {
          id: 'c1',
          name: 'nginx',
          displayName: 'nginx',
          updatePolicy: { skipDigests: ['sha256:abc', 'sha256:def'] },
        },
      ]);
      const vm = wrapper.vm as any;
      mockSelectedContainer.value = containers[0];
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'actions';
      mockUpdateContainerPolicy.mockResolvedValue({ updated: true });

      await vm.removeSkipDigestSelected('sha256:abc');
      await flushPromises();

      expect(mockUpdateContainerPolicy).toHaveBeenCalledWith('c1', 'remove-skip', {
        kind: 'digest',
        value: 'sha256:abc',
      });
    });

    it('snoozes to a specific date via snooze policy action', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0', updateKind: 'major' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;
      mockSelectedContainer.value = containers[0];
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'actions';
      mockUpdateContainerPolicy.mockResolvedValue({ updated: true });
      vm.snoozeDateInput = '2030-01-10';

      await vm.snoozeSelectedUntilDate();
      await flushPromises();

      expect(mockUpdateContainerPolicy).toHaveBeenCalledWith(
        'c1',
        'snooze',
        expect.objectContaining({
          snoozeUntil: expect.any(String),
        }),
      );
    });
  });

  describe('actionInProgress', () => {
    it('prevents concurrent actions on the same container', async () => {
      const containers = [makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0' })];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      // Simulate action already in progress on container c1
      vm.actionInProgress = new Map([['c1', 'update']]);

      // Attempting the same container should be blocked
      mockApiUpdate.mockResolvedValue({});
      await vm.executeAction('nginx', mockApiUpdate);

      expect(mockApiUpdate).not.toHaveBeenCalled();
    });

    it('allows concurrent actions on different containers', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0' }),
        makeContainer({ id: 'c2', name: 'redis', newTag: '8.0.0' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      // Simulate action already in progress on container c1
      vm.actionInProgress = new Map([['c1', 'update']]);

      // Attempting a different container should NOT be blocked
      mockApiUpdate.mockResolvedValue({});
      await vm.executeAction('redis', mockApiUpdate);

      expect(mockApiUpdate).toHaveBeenCalled();
    });
  });

  describe('ghost state', () => {
    it('holds a ghost container when it disappears during action', async () => {
      const containers = [makeContainer({ name: 'mycontainer' })];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      // Simulate the container existing in idMap
      vm.containerIdMap = { mycontainer: 'id-123' };

      // On action completion, the container disappears from the reload
      mockApiUpdate.mockResolvedValue({});
      mockGetAllContainers.mockResolvedValue([]);
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([]);
      mockFilteredContainers.value = [];

      await vm.executeAction('mycontainer', mockApiUpdate);
      await flushPromises();

      // Ghost entry should exist in actionPending
      expect(vm.actionPending.has('mycontainer')).toBe(true);
    });

    it('keeps a ghost row when only another host with the same name remains live', async () => {
      const localNode = makeContainer({
        id: 'c1',
        name: 'docker-socket-proxy',
        server: 'Datavault',
      });
      const remoteNode = makeContainer({
        id: 'c2',
        name: 'docker-socket-proxy',
        server: 'Tmvault',
      });
      const wrapper = await mountContainersView([remoteNode]);
      const vm = wrapper.vm as any;

      vm.actionPending = new Map([['docker-socket-proxy', localNode]]);

      const ghosts = vm.displayContainers.filter(
        (container: Container & { _pending?: boolean }) => {
          return container._pending;
        },
      );
      expect(ghosts).toHaveLength(1);
      expect(ghosts[0]?.id).toBe('c1');
    });

    it('uses a single poll timer for multiple pending actions', async () => {
      const first = makeContainer({ id: 'c1', name: 'alpha' });
      const second = makeContainer({ id: 'c2', name: 'beta' });
      const wrapper = await mountContainersView([first, second]);
      const vm = wrapper.vm as any;

      vm.containerIdMap = { alpha: 'id-alpha', beta: 'id-beta' };
      mockApiUpdate.mockResolvedValue({});

      mockGetAllContainers
        .mockResolvedValueOnce([{ ...second, displayName: second.name }])
        .mockResolvedValueOnce([]);

      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce([second])
        .mockReturnValueOnce([]);

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      try {
        await vm.executeAction('alpha', mockApiUpdate);
        await vm.executeAction('beta', mockApiUpdate);
        await flushPromises();

        expect(vm.actionPending.has('alpha')).toBe(true);
        expect(vm.actionPending.has('beta')).toBe(true);
        expect(setTimeoutSpy.mock.calls.filter((call) => call[1] === 2000)).toHaveLength(1);
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });
  });

  describe('container actions', () => {
    it('calls updateContainer with the correct container id', async () => {
      const containers = [makeContainer({ name: 'nginx', newTag: '2.0.0' })];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.containerIdMap = { nginx: 'nginx-id-1' };
      mockApiUpdate.mockResolvedValue({});

      // Re-mock so loadContainers still succeeds
      const apiContainers = containers.map((c) => ({ ...c, displayName: c.name }));
      mockGetAllContainers.mockResolvedValue(apiContainers);
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(containers);

      await vm.updateContainer('nginx');
      await flushPromises();

      expect(mockApiUpdate).toHaveBeenCalledWith('nginx-id-1');
    });

    it('updates the selected duplicate-name container by id instead of the shared name map', async () => {
      const localNode = makeContainer({
        id: 'datavault-id',
        name: 'tdarr_node',
        newTag: '2.0.0',
        server: 'Datavault',
      });
      const remoteNode = makeContainer({
        id: 'tmvault-id',
        name: 'tdarr_node',
        newTag: '2.0.0',
        server: 'Tmvault',
      });
      const wrapper = await mountContainersView([localNode, remoteNode]);
      const vm = wrapper.vm as any;

      vm.containerIdMap = { tdarr_node: 'tmvault-id' };
      mockApiUpdate.mockResolvedValue({});

      const apiContainers = [localNode, remoteNode].map((container) => ({
        ...container,
        displayName: container.name,
      }));
      mockGetAllContainers.mockResolvedValue(apiContainers);
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([localNode, remoteNode]);

      await vm.updateContainer(localNode);
      await flushPromises();

      expect(mockApiUpdate).toHaveBeenCalledWith('datavault-id');
    });

    it('calls scanContainer with the correct container id', async () => {
      const containers = [makeContainer({ name: 'nginx', newTag: '2.0.0' })];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.containerIdMap = { nginx: 'nginx-id-1' };
      mockScanContainer.mockResolvedValue({});

      const apiContainers = containers.map((c) => ({ ...c, displayName: c.name }));
      mockGetAllContainers.mockResolvedValue(apiContainers);
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(containers);

      await vm.scanContainer('nginx');
      await flushPromises();

      expect(mockScanContainer).toHaveBeenCalledWith('nginx-id-1');
    });

    describe('recheckContainer', () => {
      it('calls refreshContainer with the correct container id and shows success toast', async () => {
        const containers = [makeContainer({ name: 'nginx', newTag: '2.0.0' })];
        const wrapper = await mountContainersView(containers);
        const vm = wrapper.vm as any;

        vm.containerIdMap = { nginx: 'nginx-id-2' };
        mockRefreshContainer.mockResolvedValue({});

        await vm.recheckContainer('nginx');
        await flushPromises();

        expect(mockRefreshContainer).toHaveBeenCalledWith('nginx-id-2');
        expect(vm.recheckingContainerId).toBeNull();
        expect(vm.error).toBeNull();
      });

      it('does nothing when containerId cannot be resolved', async () => {
        const containers = [makeContainer({ name: 'nginx' })];
        const wrapper = await mountContainersView(containers);
        const vm = wrapper.vm as any;

        // No entry in the map → containerId is undefined → early return
        vm.containerIdMap = {};
        mockRefreshContainer.mockResolvedValue({});

        await vm.recheckContainer('nginx');
        await flushPromises();

        expect(mockRefreshContainer).not.toHaveBeenCalled();
      });

      it('shows a warning toast when refreshContainer returns undefined (container not found)', async () => {
        const containers = [makeContainer({ name: 'nginx' })];
        const wrapper = await mountContainersView(containers);
        const vm = wrapper.vm as any;

        vm.containerIdMap = { nginx: 'nginx-id-3' };
        mockRefreshContainer.mockResolvedValue(undefined);

        const { useToast } = await import('@/composables/useToast');
        const { toasts } = useToast();
        const maxIdBefore = Math.max(-1, ...toasts.value.map((t) => t.id));

        await vm.recheckContainer('nginx');
        await flushPromises();

        const newToasts = toasts.value.filter((t) => t.id > maxIdBefore);
        expect(newToasts.some((t) => t.tone === 'warning')).toBe(true);
        expect(vm.recheckingContainerId).toBeNull();
        expect(vm.error).toBeNull();
      });

      it('shows an error toast when refreshContainer throws', async () => {
        const containers = [makeContainer({ name: 'nginx' })];
        const wrapper = await mountContainersView(containers);
        const vm = wrapper.vm as any;

        vm.containerIdMap = { nginx: 'nginx-id-4' };
        mockRefreshContainer.mockRejectedValue(new Error('network error'));

        const { useToast } = await import('@/composables/useToast');
        const { toasts } = useToast();
        const maxIdBefore = Math.max(-1, ...toasts.value.map((t) => t.id));

        await vm.recheckContainer('nginx');
        await flushPromises();

        const newToasts = toasts.value.filter((t) => t.id > maxIdBefore);
        expect(newToasts.some((t) => t.tone === 'error')).toBe(true);
        expect(vm.recheckingContainerId).toBeNull();
        expect(vm.error).not.toBeNull();
      });
    });
  });

  describe('tableColumns', () => {
    it('keeps Resources out of table-header and card-mode sorting', async () => {
      const { useColumnVisibility } = await import('@/composables/useColumnVisibility');
      const mockedVisibility = vi.mocked(useColumnVisibility);
      const prevImpl = mockedVisibility.getMockImplementation();
      mockedVisibility.mockReturnValueOnce({
        allColumns: [
          { key: 'icon', label: '', align: 'text-center', required: true },
          { key: 'name', label: 'Container', align: 'text-left', required: true },
          {
            key: 'links',
            label: 'Resources',
            align: 'text-center',
            required: true,
            px: 'px-1',
            size: 152,
            minSize: 152,
            maxSize: 152,
            autoSize: 'fixed',
          },
        ],
        visibleColumns: mockVisibleColumns,
        autoHiddenColumns: computed(() => []),
        hiddenColumnKeys: computed(() => []),
        toggleColumn: vi.fn(),
        resetColumns: vi.fn(),
      } as any);

      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      expect(vm.tableColumns.find((column: any) => column.key === 'links')).toMatchObject({
        sortable: false,
        px: 'px-1',
      });

      if (prevImpl) mockedVisibility.mockImplementation(prevImpl);
    });

    it('maps headerTooltip from headerTooltipKey when present in allColumns', async () => {
      const { useColumnVisibility } = await import('@/composables/useColumnVisibility');
      const mockedVisibility = vi.mocked(useColumnVisibility);
      const prevImpl = mockedVisibility.getMockImplementation();
      mockedVisibility.mockReturnValueOnce({
        allColumns: [
          {
            key: 'kind',
            label: 'Update',
            labelKey: 'containersView.columns.update',
            headerTooltipKey: 'containersView.columns.updateTooltip',
            align: 'text-center',
            required: false,
            px: 'px-3',
            size: 128,
            minSize: 116,
            maxSize: 180,
            priority: 60,
          },
          {
            key: 'name',
            label: 'Container',
            labelKey: 'containersView.columns.container',
            align: 'text-left',
            required: true,
            px: 'px-5',
            size: 360,
            minSize: 220,
            maxSize: 640,
          },
        ],
        visibleColumns: mockVisibleColumns,
        autoHiddenColumns: computed(() => []),
        hiddenColumnKeys: computed(() => []),
        toggleColumn: vi.fn(),
        resetColumns: vi.fn(),
      } as any);

      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      const kindCol = vm.tableColumns.find((c: any) => c.key === 'kind');
      expect(kindCol).toBeDefined();
      // t() resolves the key — just verify it's a non-empty string (the tooltip is set)
      expect(typeof kindCol.headerTooltip).toBe('string');
      expect(kindCol.headerTooltip).toBeTruthy();

      const nameCol = vm.tableColumns.find((c: any) => c.key === 'name');
      expect(nameCol).toBeDefined();
      expect(nameCol.headerTooltip).toBeUndefined();

      if (prevImpl) mockedVisibility.mockImplementation(prevImpl);
    });

    it('returns undefined headerTooltip for columns without headerTooltipKey in default mock', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      // All columns in the default mock lack headerTooltipKey, so all should have undefined headerTooltip
      for (const col of vm.tableColumns) {
        expect(col.headerTooltip).toBeUndefined();
      }
    });

    it('omits inert cardPriority metadata while preserving auto-hide priority', async () => {
      const { useColumnVisibility } = await import('@/composables/useColumnVisibility');
      const mockedVisibility = vi.mocked(useColumnVisibility);
      const prevImpl = mockedVisibility.getMockImplementation();
      mockedVisibility.mockReturnValueOnce({
        allColumns: [
          { key: 'name', label: 'Container', align: 'text-left', required: true },
          { key: 'kind', label: 'Update', align: 'text-center', priority: 60, cardPriority: 10 },
          { key: 'server', label: 'Host', align: 'text-center', priority: 70, cardPriority: -1 },
        ],
        visibleColumns: mockVisibleColumns,
        autoHiddenColumns: computed(() => []),
        hiddenColumnKeys: computed(() => []),
        toggleColumn: vi.fn(),
        resetColumns: vi.fn(),
      } as any);

      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      const kindCol = vm.tableColumns.find((c: any) => c.key === 'kind');
      expect(kindCol).not.toHaveProperty('cardPriority');
      expect(kindCol.priority).toBe(60);

      const serverCol = vm.tableColumns.find((c: any) => c.key === 'server');
      expect(serverCol).not.toHaveProperty('cardPriority');
      expect(serverCol.priority).toBe(70);

      if (prevImpl) mockedVisibility.mockImplementation(prevImpl);
    });
  });

  describe('availableContentWidth', () => {
    it('falls back to the sidebar/panel estimate before any content-width measurement arrives', async () => {
      mockWindowWidth.value = 1440;
      mockDetailPanelOpen.value = false;
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      // sidebarPx=240 (desktop, sidebar not collapsed by default) + contentPx=48, panel closed.
      expect(vm.availableContentWidth).toBe(1440 - 240 - 48);
    });

    it.each(['sm', 'md', 'lg'] as const)(
      'uses the real DataViewLayout measurement once emitted, regardless of panelSize=%s',
      async (size) => {
        mockDetailPanelOpen.value = true;
        mockPanelSize.value = size;
        const wrapper = await mountContainersView([makeContainer()]);
        const vm = wrapper.vm as any;

        const layout = wrapper.findComponent(childStubs.DataViewLayout as ComponentOptions<any>);
        layout.vm.$emit('content-width', 905);
        await flushPromises();

        // The old hand-rolled formula subtracted a fixed PANEL_WIDTH_PX[panelSize] (sm=420,
        // md=560, lg=720) and was ~23px too generous versus the real box. Once a real
        // measurement has been emitted, availableContentWidth must equal it exactly — the same
        // number for every panelSize — because DataViewLayout's ResizeObserver already accounts
        // for the actual panel width, the flexbox gap, and the panel's own margins.
        expect(vm.availableContentWidth).toBe(905);
      },
    );

    it('prefers the latest measurement over the fallback once one has arrived', async () => {
      mockWindowWidth.value = 1440;
      mockDetailPanelOpen.value = false;
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      expect(vm.availableContentWidth).toBe(1440 - 240 - 48);

      const layout = wrapper.findComponent(childStubs.DataViewLayout as ComponentOptions<any>);
      layout.vm.$emit('content-width', 1111);
      await flushPromises();

      expect(vm.availableContentWidth).toBe(1111);
    });
  });

  describe('detail panel', () => {
    it('does not show detail panel when no container is selected', async () => {
      mockSelectedContainer.value = null;
      const wrapper = await mountContainersView([makeContainer()]);
      expect(wrapper.find('.detail-panel').exists()).toBe(false);
    });

    it('shows detail panel when a container is selected', async () => {
      const c = makeContainer();
      const wrapper = await mountContainersView([c]);
      // Set after mount so the helper's reset doesn't overwrite
      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      await flushPromises();
      expect(wrapper.find('.detail-panel').exists()).toBe(true);
      expect(wrapper.find('[data-test="container-side-detail"]').exists()).toBe(true);
    });

    it('loads vulnerabilities and sbom for selected container details', async () => {
      const c = makeContainer({ id: 'container-1', name: 'nginx' });
      const wrapper = await mountContainersView([c]);
      mockGetContainerVulnerabilities.mockResolvedValue({
        status: 'scanned',
        summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
        vulnerabilities: [{ id: 'CVE-2026-1', severity: 'CRITICAL' }],
      });
      mockGetContainerSbom.mockResolvedValue({
        format: 'spdx-json',
        document: { spdxVersion: 'SPDX-2.3' },
      });

      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      await flushPromises();

      expect(mockGetContainerVulnerabilities).toHaveBeenCalledWith('container-1');
      expect(mockGetContainerSbom).toHaveBeenCalledWith('container-1', 'spdx-json');

      wrapper.unmount();
    });

    it('omits SBOM controls and reads while runtime is pending and disabled', async () => {
      const runtime = Promise.withResolvers<unknown>();
      vi.mocked(getSecurityRuntime).mockReturnValueOnce(runtime.promise);
      const c = makeContainer({ id: 'container-1', name: 'nginx' });
      const wrapper = await mountContainersView([c]);
      expect(getSecurityRuntime).not.toHaveBeenCalled();

      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      await flushPromises();
      expect(getSecurityRuntime).toHaveBeenCalledTimes(1);
      expect(mockGetContainerVulnerabilities).toHaveBeenCalledWith('container-1');
      expect(wrapper.find('option[value="spdx-json"]').exists()).toBe(false);
      expect(mockGetContainerSbom).not.toHaveBeenCalled();

      runtime.resolve({ sbom: { enabled: false } });
      await flushPromises();
      expect(wrapper.find('option[value="spdx-json"]').exists()).toBe(false);
      expect(mockGetContainerSbom).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it('rechecks an unavailable security runtime on the next container selection', async () => {
      vi.mocked(getSecurityRuntime).mockRejectedValueOnce(new Error('runtime unavailable'));
      const first = makeContainer({ id: 'container-1', name: 'nginx' });
      const second = makeContainer({ id: 'container-2', name: 'redis' });
      const wrapper = await mountContainersView([first, second]);

      mockSelectedContainer.value = first;
      await flushPromises();
      expect(mockGetContainerSbom).not.toHaveBeenCalled();

      mockSelectedContainer.value = second;
      await flushPromises();
      expect(mockGetContainerSbom).toHaveBeenCalledExactlyOnceWith('container-2', 'spdx-json');
      wrapper.unmount();
    });

    it('loads and renders update operation history when opening actions tab', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'container-1', name: 'nginx' });
        const wrapper = await mountContainersView([c]);

        mockGetContainerUpdateOperations.mockResolvedValue([
          {
            id: 'op-1',
            status: 'rolled-back',
            phase: 'rollback-failed',
            rollbackReason: 'health_gate_failed',
            updatedAt: '2026-02-28T10:00:00.000Z',
          },
        ]);

        mockSelectedContainer.value = c;
        mockDetailPanelOpen.value = true;
        mockActiveDetailTab.value = 'actions';
        await flushPromises();
        await vi.advanceTimersByTimeAsync(300);
        await flushPromises();

        expect(mockGetContainerUpdateOperations).toHaveBeenCalledWith('container-1');
        expect(wrapper.text()).toContain('Update operation history');
        expect(wrapper.text()).toContain('op-1');
        expect(wrapper.text()).toContain('Rolled back');
        expect(wrapper.text()).toContain('Rollback failed');
        expect(wrapper.text()).toContain('Health check failed');
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows registry error message when selected container has one', async () => {
      const c = makeContainer() as Container & { registryError?: string };
      c.registryError = 'Registry request failed: unauthorized';
      const wrapper = await mountContainersView([c]);
      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();
      expect(wrapper.text()).toContain('Registry request failed: unauthorized');
    });

    it('shows no-update reason when selected container has noUpdateReason', async () => {
      const c = makeContainer({ newTag: null }) as Container & { noUpdateReason?: string };
      c.noUpdateReason =
        'Strict tag-family policy filtered out 1 higher semver tag(s) outside the inferred family.';
      const wrapper = await mountContainersView([c]);
      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();
      expect(wrapper.text()).toContain('Strict tag-family policy filtered out 1 higher semver');
    });

    it('shows release notes link when selected container has releaseLink', async () => {
      const c = makeContainer({ newTag: '2.0.0' }) as Container & { releaseLink?: string };
      c.releaseLink = 'https://example.com/changelog';
      const wrapper = await mountContainersView([c]);
      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();
      const releaseLink = wrapper.find('a[href="https://example.com/changelog"]');
      expect(releaseLink.exists()).toBe(true);
    });

    it('shows trigger include/exclude filters in overview', async () => {
      const c = makeContainer({
        newTag: '2.0.0',
      } as any) as Container & { triggerInclude?: string; triggerExclude?: string };
      c.triggerInclude = 'slack.default:major';
      c.triggerExclude = 'discord.default';
      const wrapper = await mountContainersView([c]);
      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();

      expect(wrapper.text()).toContain('slack.default:major');
      expect(wrapper.text()).toContain('discord.default');
    });

    it('shows image metadata in overview for selected container', async () => {
      const c = makeContainer({ id: 'container-1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [
          {
            id: 'container-1',
            name: 'nginx',
            displayName: 'nginx',
            image: {
              name: 'nginx',
              architecture: 'amd64',
              os: 'linux',
              created: '2026-01-02T03:04:05.000Z',
              digest: {
                value: 'sha256:metadata-digest',
              },
            },
          },
        ],
      );

      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();

      expect(wrapper.text()).toContain('Image metadata');
      expect(wrapper.text()).toContain('amd64');
      expect(wrapper.text()).toContain('linux');
      expect(wrapper.text()).toContain('sha256:metadata-digest');
      expect(wrapper.text()).toContain('2026');
    });

    it('shows runtime Entrypoint/Cmd origins from container labels', async () => {
      const c = makeContainer({ id: 'container-1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [
          {
            id: 'container-1',
            name: 'nginx',
            displayName: 'nginx',
            watcher: 'local',
            labels: {
              'dd.runtime.entrypoint.origin': 'explicit',
              'dd.runtime.cmd.origin': 'inherited',
            },
          },
        ],
      );

      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();

      expect(wrapper.text()).toContain('Runtime process');
      expect(wrapper.text()).toContain('Entrypoint');
      expect(wrapper.text()).toContain('Explicit');
      expect(wrapper.text()).toContain('Cmd');
      expect(wrapper.text()).toContain('Inherited');
    });

    it('shows lifecycle hooks from container labels in overview', async () => {
      const c = makeContainer({ id: 'container-1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [
          {
            id: 'container-1',
            name: 'nginx',
            displayName: 'nginx',
            watcher: 'local',
            labels: {
              'dd.hook.pre': 'echo before',
              'dd.hook.post': 'echo after',
              'dd.hook.timeout': '30000',
            },
          },
        ],
      );

      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();

      expect(wrapper.text()).toContain('Lifecycle hooks');
      expect(wrapper.text()).toContain('echo before');
      expect(wrapper.text()).toContain('echo after');
      expect(wrapper.text()).toContain('30000ms');
      expect(wrapper.text()).toContain('Template variables');
      expect(wrapper.text()).toContain('DD_CONTAINER_NAME');
      expect(wrapper.text()).toContain('DD_UPDATE_TO');
    });

    it('shows auto-rollback config from container labels in overview', async () => {
      const c = makeContainer({ id: 'container-1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [
          {
            id: 'container-1',
            name: 'nginx',
            displayName: 'nginx',
            watcher: 'local',
            labels: {
              'dd.rollback.auto': 'true',
              'dd.rollback.window': '120000',
              'dd.rollback.interval': '5000',
            },
          },
        ],
      );

      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();

      expect(wrapper.text()).toContain('Enabled');
      expect(wrapper.text()).toContain('120000ms');
      expect(wrapper.text()).toContain('5000ms');
    });

    it('shows runtime drift warning when origin metadata is unknown', async () => {
      const c = makeContainer({ id: 'container-1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [
          {
            id: 'container-1',
            name: 'nginx',
            displayName: 'nginx',
            watcher: 'local',
            labels: {},
          },
        ],
      );

      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();

      expect(wrapper.text()).toContain('Runtime origin metadata is missing');
    });
  });

  describe('full page mode', () => {
    it('hides DataViewLayout when containerFullPage is true', async () => {
      const c = makeContainer();
      const wrapper = await mountContainersView([c]);
      // Set after mount so the helper's reset doesn't overwrite
      mockContainerFullPage.value = true;
      mockSelectedContainer.value = c;
      await flushPromises();
      // The v-if="!containerFullPage" should hide DataViewLayout
      expect(wrapper.find('.data-view-layout').exists()).toBe(false);
      expect(wrapper.find('[data-test="container-full-page-detail"]').exists()).toBe(true);
    });

    it('renders the extracted full-page tab content component', async () => {
      const c = makeContainer();
      const wrapper = await mountContainersView([c]);

      mockContainerFullPage.value = true;
      mockSelectedContainer.value = c;
      mockActiveDetailTab.value = 'overview';
      await flushPromises();

      expect(wrapper.find('[data-test="container-full-page-tab-content"]').exists()).toBe(true);
    });
  });

  describe('error handling', () => {
    it('sets error when getAllContainers fails', async () => {
      mockGetAllContainers.mockRejectedValue(new Error('API down'));
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([]);
      mockFilteredContainers.value = [];

      const wrapper = mountWithPlugins(ContainersView, {
        global: { stubs: childStubs },
      });
      await flushPromises();

      const vm = wrapper.vm as any;
      expect(vm.error).toBe('API down');
    });

    it('sets error when recheckAll fails', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      mockRefreshAllContainers.mockRejectedValue(new Error('Auth expired'));

      await vm.recheckAll();
      await flushPromises();

      expect(vm.error).toBe('Auth expired');
      expect(vm.rechecking).toBe(false);
    });

    it('warns with the watcher names when a recheck was incomplete', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      useToast().toasts.value = [];
      mockRefreshAllContainers.mockResolvedValue({ incomplete: ['docker.local', 'docker.edge'] });

      await vm.recheckAll();
      await flushPromises();

      expect(useToast().toasts.value).toEqual([
        expect.objectContaining({
          tone: 'warning',
          title: 'Recheck was incomplete for: docker.local, docker.edge',
        }),
      ]);
      expect(vm.error).toBeNull();
    });

    it('stays quiet when a recheck was complete', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      useToast().toasts.value = [];
      mockRefreshAllContainers.mockResolvedValue({ coalesced: false });

      await vm.recheckAll();
      await flushPromises();

      expect(useToast().toasts.value).toEqual([]);
    });

    it('clears previous error when recheckAll succeeds', async () => {
      const containers = [makeContainer()];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.error = 'Previous error';
      mockRefreshAllContainers.mockResolvedValue([]);

      await vm.recheckAll();
      await flushPromises();

      expect(vm.error).toBeNull();
    });
  });

  describe('grouping', () => {
    beforeEach(() => {
      localStorage.removeItem('dd-preferences');
    });

    it('groupByStack defaults to false', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;
      expect(vm.groupByStack).toBe(false);
    });

    it('applies groupByStack=true from route query', async () => {
      mockRoute.query = { groupByStack: 'true' };
      const wrapper = await mountContainersView([makeContainer()]);
      expect((wrapper.vm as any).groupByStack).toBe(true);
    });

    it('applies groupByStack=1 from route query', async () => {
      mockRoute.query = { groupByStack: '1' };
      const wrapper = await mountContainersView([makeContainer()]);
      expect((wrapper.vm as any).groupByStack).toBe(true);
    });

    it('does not override groupByStack preference when query param is absent', async () => {
      mockRoute.query = {};
      const wrapper = await mountContainersView([makeContainer()]);
      expect((wrapper.vm as any).groupByStack).toBe(false);
    });

    it('sets groupByStack to false for invalid query values', async () => {
      mockRoute.query = { groupByStack: 'yes' };
      const wrapper = await mountContainersView([makeContainer()]);
      expect((wrapper.vm as any).groupByStack).toBe(false);
    });

    it('renderGroups returns a single flat group when groupByStack is false', async () => {
      const containers = [makeContainer(), makeContainer({ id: 'c2', name: 'redis' })];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;
      expect(vm.renderGroups).toHaveLength(1);
      expect(vm.renderGroups[0].key).toBe('__flat__');
      expect(vm.renderGroups[0].containers).toHaveLength(2);
    });

    it('groups containers by stack membership when enabled', async () => {
      const containers = [
        makeContainer({ name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
        makeContainer({ id: 'c3', name: 'postgres' }),
        makeContainer({ id: 'c4', name: 'mongo' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = {
        nginx: 'web-stack',
        redis: 'web-stack',
        postgres: 'db-stack',
        mongo: 'db-stack',
      };
      await flushPromises();

      const groups = vm.groupedContainers;
      expect(groups).toHaveLength(2);
      expect(groups[0].key).toBe('db-stack');
      expect(groups[0].containers).toHaveLength(2);
      expect(groups[1].key).toBe('web-stack');
      expect(groups[1].containers).toHaveLength(2);
    });

    it('lets a persistent manual group override server and Compose membership', async () => {
      const nginx = makeContainer({
        id: 'c-nginx',
        identityKey: 'agent::watcher::nginx',
        name: 'nginx',
      });
      const redis = makeContainer({
        id: 'c-redis',
        identityKey: 'agent::watcher::redis',
        name: 'redis',
      });
      const wrapper = await mountContainersView([nginx, redis]);
      const vm = wrapper.vm as any;
      const { preferences } = await import('@/preferences/store');

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'compose-stack', redis: 'compose-stack' };
      preferences.containers.manualGroups['agent::watcher::nginx'] = 'edge-services';
      await flushPromises();

      expect(vm.groupedContainers).toEqual([
        expect.objectContaining({
          key: 'compose-stack',
          containers: [expect.objectContaining({ name: 'redis' })],
        }),
        expect.objectContaining({
          key: 'edge-services',
          containers: [expect.objectContaining({ name: 'nginx' })],
        }),
      ]);
    });

    it('clears a manual group override back to server and Compose membership', async () => {
      const nginx = makeContainer({
        id: 'c-nginx',
        identityKey: 'agent::watcher::nginx',
        name: 'nginx',
      });
      const wrapper = await mountContainersView([nginx]);
      const vm = wrapper.vm as any;
      const { preferences } = await import('@/preferences/store');

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'compose-stack' };
      vm.setContainerManualGroup(nginx, 'edge-services');
      expect(preferences.containers.manualGroups).toEqual({
        'agent::watcher::nginx': 'edge-services',
      });
      expect(vm.groupedContainers[0].key).toBe('edge-services');

      vm.clearContainerManualGroup(nginx);
      await flushPromises();

      expect(preferences.containers.manualGroups).toEqual({});
      expect(vm.groupedContainers[0].key).toBe('compose-stack');
    });

    it('keeps an explicitly assigned one-container manual group visible', async () => {
      const nginx = makeContainer({
        id: 'c-nginx',
        identityKey: 'agent::watcher::nginx',
        name: 'nginx',
      });
      const wrapper = await mountContainersView([nginx]);
      const vm = wrapper.vm as any;
      const { preferences } = await import('@/preferences/store');

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'edge-services' };
      vm.groupAssignedSizeMap = { 'edge-services': 1 };
      preferences.containers.manualGroups['agent::watcher::nginx'] = 'edge-services';
      await flushPromises();

      expect(vm.groupedContainers).toHaveLength(1);
      expect(vm.groupedContainers[0].key).toBe('edge-services');
      expect(vm.groupedContainers[0].name).toBe('edge-services');
    });

    it('opens an accessible group editor and saves the override from the UI', async () => {
      const nginx = makeContainer({
        id: 'c-nginx',
        identityKey: 'agent::watcher::nginx',
        name: 'nginx',
      });
      const wrapper = await mountContainersView([nginx]);
      const vm = wrapper.vm as any;
      const { preferences } = await import('@/preferences/store');

      vm.openContainerGroupDialog(nginx);
      await flushPromises();

      const dialogElement = document.body.querySelector('[role="dialog"]');
      expect(dialogElement).not.toBeNull();
      const dialog = new DOMWrapper(dialogElement!);
      expect(dialog.attributes('aria-modal')).toBe('true');
      expect(dialog.attributes('aria-labelledby')).toBe('container-group-dialog-title');
      expect(dialog.get('label').attributes('for')).toBe('container-group-name');

      await dialog.get('input').setValue('  edge-services  ');
      await dialog.get('[data-test="save-container-group"]').trigger('click');
      await flushPromises();

      expect(preferences.containers.manualGroups).toEqual({
        'agent::watcher::nginx': 'edge-services',
      });
      expect(vm.groupByStack).toBe(true);
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });

    it('offers a clear action only for an existing manual override', async () => {
      const nginx = makeContainer({
        id: 'c-nginx',
        identityKey: 'agent::watcher::nginx',
        name: 'nginx',
      });
      const wrapper = await mountContainersView([nginx]);
      const vm = wrapper.vm as any;
      const { preferences } = await import('@/preferences/store');

      preferences.containers.manualGroups['agent::watcher::nginx'] = 'edge-services';
      vm.openContainerGroupDialog(nginx);
      await flushPromises();

      const clearButton = document.body.querySelector('[data-test="clear-container-group"]');
      expect(clearButton).not.toBeNull();
      await new DOMWrapper(clearButton!).trigger('click');
      await flushPromises();

      expect(preferences.containers.manualGroups).toEqual({});
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });

    it('places ungrouped containers last', async () => {
      const containers = [
        makeContainer({ name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
        makeContainer({ id: 'c3', name: 'solo' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack', redis: 'web-stack' };
      await flushPromises();

      const groups = vm.groupedContainers;
      expect(groups).toHaveLength(2);
      expect(groups[0].key).toBe('web-stack');
      expect(groups[1].key).toBe('__ungrouped__');
      expect(groups[1].name).toBeNull();
      expect(groups[1].containers).toHaveLength(1);
    });

    it('flattens single-container stacks into ungrouped bucket', async () => {
      const containers = [
        makeContainer({ name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
        makeContainer({ id: 'c3', name: 'postgres' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack', redis: 'web-stack', postgres: 'db-stack' };
      // db-stack has an assigned size of 1 — it is a genuine singleton and should flatten
      vm.groupAssignedSizeMap = { 'web-stack': 2, 'db-stack': 1 };
      await flushPromises();

      const groups = vm.groupedContainers;
      // db-stack has only 1 container, so it should be flattened into ungrouped
      expect(groups).toHaveLength(2);
      expect(groups[0].key).toBe('web-stack');
      expect(groups[0].containers).toHaveLength(2);
      expect(groups[1].key).toBe('__ungrouped__');
      expect(groups[1].name).toBeNull();
      expect(groups[1].containers).toHaveLength(1);
      expect(groups[1].containers[0].name).toBe('postgres');
    });

    it('flattens all single-container stacks when none have multiple containers', async () => {
      const containers = [
        makeContainer({ name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack', redis: 'db-stack' };
      // Both stacks are genuine singletons (assigned size 1)
      vm.groupAssignedSizeMap = { 'web-stack': 1, 'db-stack': 1 };
      await flushPromises();

      const groups = vm.groupedContainers;
      // Both stacks have only 1 container — all flattened into a single ungrouped bucket
      expect(groups).toHaveLength(1);
      expect(groups[0].key).toBe('__ungrouped__');
      expect(groups[0].containers).toHaveLength(2);
    });

    it('does not flatten a multi-container stack that transiently shows only 1 live container mid-update', async () => {
      // Regression guard for GitHub Discussion #371: during a docker recreate a
      // 2-container stack momentarily has only 1 live container. The flatten rule
      // must check the API-assigned size, not the transient live count.
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      // Only 1 live container in web-stack right now (mid-update), but the API
      // assigned 2 containers to this stack.
      vm.groupMembershipMap = { nginx: 'web-stack' };
      vm.groupAssignedSizeMap = { 'web-stack': 2 };
      await flushPromises();

      const groups = vm.groupedContainers;
      // web-stack must NOT be flattened — it should render as a named group
      const webStack = groups.find((group: { key: string }) => group.key === 'web-stack');
      expect(webStack).toBeDefined();
      expect(webStack?.containers).toHaveLength(1);
      // redis is ungrouped (not in groupMembershipMap)
      const ungrouped = groups.find((group: { key: string }) => group.key === '__ungrouped__');
      expect(ungrouped?.containers.map((c: { name: string }) => c.name)).toContain('redis');
    });

    it('does not flatten a stack when assigned size is undefined (key absent from groupAssignedSizeMap)', async () => {
      // If the group key is present in groupMembershipMap but missing from
      // groupAssignedSizeMap (e.g. transiently absent during a mid-update API
      // reload), a 1-live-container stack must NOT be flattened — the strict
      // === 1 check prevents undefined from matching.
      const containers = [makeContainer({ id: 'c1', name: 'nginx' })];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack' };
      vm.groupAssignedSizeMap = {}; // web-stack not present → undefined
      await flushPromises();

      const groups = vm.groupedContainers;
      // web-stack has assigned size undefined — must NOT be flattened
      const webStack = groups.find((group: { key: string }) => group.key === 'web-stack');
      expect(webStack).toBeDefined();
      expect(webStack?.containers).toHaveLength(1);
      const ungrouped = groups.find((group: { key: string }) => group.key === '__ungrouped__');
      expect(ungrouped).toBeUndefined();
    });

    it('persists toggle state to preferences', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      await flushPromises();
      const { flushPreferences } = await import('@/preferences/store');
      flushPreferences();
      const prefs1 = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(prefs1.containers.groupByStack).toBe(true);

      vm.groupByStack = false;
      await flushPromises();
      flushPreferences();
      const prefs2 = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(prefs2.containers.groupByStack).toBe(false);
    });

    describe('dependency grouping (#219)', () => {
      it('re-renders a row when only its dependency counts change', async () => {
        const first = makeContainer({ id: 'c-web', name: 'web' });
        const wrapper = await mountContainersView([first]);
        const vm = wrapper.vm as any;
        const before = vm.containers[0];
        expect(before.dependencyCount ?? 0).toBe(0);

        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue([
          { ...first, dependencyCount: 2, dependentCount: 1 },
        ]);
        await vm.loadContainers();
        await flushPromises();

        expect(vm.containers[0].dependencyCount).toBe(2);
        expect(vm.containers[0].dependentCount).toBe(1);
      });

      function seedDependencyGraph() {
        useDependencyGraph().graph.value = {
          nodes: [
            { id: 'c-db', name: 'db', displayName: 'db' },
            { id: 'c-web', name: 'web', displayName: 'web' },
            { id: 'c-api', name: 'api', displayName: 'api' },
          ],
          edges: [
            { from: 'c-web', to: 'c-db', action: 'update', source: 'label' },
            { from: 'c-api', to: 'c-db', action: 'update', source: 'label' },
          ],
          cycles: [],
          unresolved: [],
          crossHostIgnored: [],
        };
      }

      it('groups each dependency tree parent-first and leaves the rest ungrouped', async () => {
        const containers = [
          makeContainer({ id: 'c-web', name: 'web', newTag: '2.0.0' }),
          makeContainer({ id: 'c-solo', name: 'solo' }),
          makeContainer({ id: 'c-db', name: 'db', newTag: '2.0.0' }),
          makeContainer({ id: 'c-api', name: 'api' }),
        ];
        const wrapper = await mountContainersView(containers);
        const vm = wrapper.vm as any;
        seedDependencyGraph();

        vm.groupByDependency = true;
        await flushPromises();

        const [tree, ungrouped] = vm.renderGroups;
        expect(vm.renderGroups).toHaveLength(2);
        expect(tree.key).toBe('dependency:c-api');
        expect(tree.name).toBe('db');
        expect(tree.dependencyRootId).toBe('c-db');
        expect(tree.containers.map((c: any) => c.name)).toEqual(['db', 'api', 'web']);
        expect(tree.dependencyDepths).toEqual({ 'c-db': 0, 'c-api': 1, 'c-web': 1 });
        expect(tree.containerCount).toBe(3);
        expect(tree.updatesAvailable).toBe(2);
        expect(tree.updatableCount).toBe(2);
        expect(ungrouped.key).toBe('__ungrouped__');
        expect(ungrouped.name).toBeNull();
        expect(ungrouped.containers.map((c: any) => c.name)).toEqual(['solo']);
      });

      it('omits the ungrouped group when every container is in a tree', async () => {
        const wrapper = await mountContainersView([
          makeContainer({ id: 'c-db', name: 'db' }),
          makeContainer({ id: 'c-web', name: 'web' }),
        ]);
        const vm = wrapper.vm as any;
        seedDependencyGraph();

        vm.groupByDependency = true;
        await flushPromises();

        expect(vm.renderGroups.map((group: any) => group.key)).toEqual(['dependency:c-db']);
      });

      it('turns stack grouping off when dependency grouping is turned on, and back', async () => {
        const wrapper = await mountContainersView([makeContainer()]);
        const vm = wrapper.vm as any;

        vm.groupByStack = true;
        await flushPromises();
        vm.groupByDependency = true;
        await flushPromises();
        expect(vm.groupByStack).toBe(false);
        expect(vm.groupByDependency).toBe(true);

        vm.groupByStack = true;
        await flushPromises();
        expect(vm.groupByDependency).toBe(false);
        expect(vm.groupByStack).toBe(true);

        vm.groupByDependency = false;
        await flushPromises();
        expect(vm.groupByStack).toBe(true);
      });
    });

    it('toggles collapse state for groups', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      vm.toggleGroupCollapse('web-stack');
      expect(vm.collapsedGroups.has('web-stack')).toBe(true);

      vm.toggleGroupCollapse('web-stack');
      expect(vm.collapsedGroups.has('web-stack')).toBe(false);
    });

    it('expandAllGroups clears collapsedGroups', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      vm.collapsedGroups = new Set(['web-stack', 'db-stack', 'cache-stack']);
      expect(vm.collapsedGroups.size).toBe(3);

      vm.expandAllGroups();
      expect(vm.collapsedGroups.size).toBe(0);
    });

    it('collapseAllGroups collapses every non-flat group key from renderGroups', async () => {
      // Need ≥2 containers per named group — the view flattens single-container
      // stacks into __ungrouped__ and they won't appear as collapsible group keys.
      const containers = [
        makeContainer({ name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
        makeContainer({ id: 'c3', name: 'postgres' }),
        makeContainer({ id: 'c4', name: 'mysql' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = {
        nginx: 'web-stack',
        redis: 'web-stack',
        postgres: 'db-stack',
        mysql: 'db-stack',
      };
      await flushPromises();

      expect(vm.collapsedGroups.size).toBe(0);
      vm.collapseAllGroups();

      const collapsedKeys = [...vm.collapsedGroups];
      expect(collapsedKeys).toContain('web-stack');
      expect(collapsedKeys).toContain('db-stack');
      expect(collapsedKeys).not.toContain('__flat__');
    });

    it('allGroupsCollapsed reflects collapsed state correctly', async () => {
      // Need ≥2 containers per named group so each stack appears as a real
      // collapsible group key (single-container stacks are flattened to __ungrouped__).
      const containers = [
        makeContainer({ name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
        makeContainer({ id: 'c3', name: 'postgres' }),
        makeContainer({ id: 'c4', name: 'mysql' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      // No collapsible groups (flat mode) → false
      expect(vm.allGroupsCollapsed).toBe(false);

      vm.groupByStack = true;
      vm.groupMembershipMap = {
        nginx: 'web-stack',
        redis: 'web-stack',
        postgres: 'db-stack',
        mysql: 'db-stack',
      };
      await flushPromises();

      // Some groups present but none collapsed → false
      expect(vm.allGroupsCollapsed).toBe(false);

      // Collapse only one of two groups → still false
      vm.collapsedGroups = new Set(['web-stack']);
      await flushPromises();
      expect(vm.allGroupsCollapsed).toBe(false);

      // All non-flat groups collapsed → true
      vm.collapsedGroups = new Set(['web-stack', 'db-stack']);
      await flushPromises();
      expect(vm.allGroupsCollapsed).toBe(true);
    });

    it('counts updates within groups from actual container data', async () => {
      const containers = [
        makeContainer({ name: 'nginx', newTag: '2.0.0', updateKind: 'major' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack', redis: 'web-stack' };
      await flushPromises();

      const groups = vm.groupedContainers;
      expect(groups[0].updatesAvailable).toBe(1);
      expect(groups[0].containerCount).toBe(2);
    });

    it('shows grouped stack headers when grouping is enabled', async () => {
      const containers = [
        makeContainer({ name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      expect(wrapper.text()).not.toContain('web-stack');

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack', redis: 'web-stack' };
      await flushPromises();

      expect(wrapper.text()).toContain('web-stack');
    });

    it('updates all eligible containers in a group', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0', updateKind: 'major' }),
        makeContainer({
          id: 'c2',
          name: 'redis',
          newTag: '7.0.0',
          updateKind: 'major',
          bouncer: 'blocked',
        }),
        makeContainer({ id: 'c3', name: 'postgres', newTag: '15.0.0', updateKind: 'major' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack', redis: 'web-stack', postgres: 'web-stack' };
      await flushPromises();

      await vm.updateAllInGroup(vm.groupedContainers[0]);

      expect(mockApiUpdateBulk).not.toHaveBeenCalled();
      expect(useConfirmDialog().visible.value).toBe(true);
      await useConfirmDialog().accept();
      expect(mockApiUpdateBulk).toHaveBeenCalledWith(['c1', 'c3']);
      expect(mockApiUpdate).not.toHaveBeenCalled();
    });

    it('keeps renewed stack consent visible after a parent becomes blocked', async () => {
      const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
      const db = makeContainer({ id: 'db', name: 'db', newTag: '2.0.0' });
      const wrapper = await mountContainersView([web, db]);
      const vm = wrapper.vm as any;
      const dialog = useConfirmDialog();
      dialog.dismiss();
      const renderedDialog = mountWithPlugins(ConfirmDialog, {
        global: { stubs: { ConfirmDialog: false, teleport: true } },
      });
      mountedWrappers.push(renderedDialog);
      try {
        useDependencyGraph().graph.value = {
          nodes: [web, db].map(({ id, name }) => ({ id, name, displayName: name })),
          edges: [{ from: 'web', to: 'db', action: 'update', source: 'label' }],
          cycles: [],
          unresolved: [],
          crossHostIgnored: [],
        };
        vm.updateAllInGroup({ key: 'web-stack', containers: [web, db] });
        await flushPromises();
        expect(renderedDialog.get('[role="dialog"]').text()).not.toContain('depends on');
        vm.containers.find((container: Container) => container.id === 'db').bouncer = 'blocked';
        mockGetAllContainers.mockClear();

        await renderedDialog.get('button[aria-label="Update 2 containers"]').trigger('click');
        await flushPromises();

        expect(dialog.visible.value).toBe(true);
        expect(dialog.current.value?.header).toBe('Update 1 container');
        expect(renderedDialog.get('[role="dialog"]').text()).toContain('web depends on db');
        expect(mockApiUpdateBulk).not.toHaveBeenCalled();
        expect(mockGetAllContainers).not.toHaveBeenCalled();
        expect(vm.isContainerUpdateInProgress(web)).toBe(false);
        expect(vm.isContainerUpdateInProgress(db)).toBe(false);
        expect(vm.actionPending.size).toBe(0);

        await renderedDialog.get('button[aria-label="Update anyway"]').trigger('click');
        await flushPromises();
        expect(mockApiUpdateBulk).toHaveBeenCalledExactlyOnceWith(['web']);
        expect(dialog.visible.value).toBe(false);
        expect(dialog.current.value).toBeNull();
        expect(renderedDialog.find('[role="dialog"]').exists()).toBe(false);
      } finally {
        dialog.dismiss();
        resetDependencyGraphState();
      }
    });

    it.each(['reject', 'dismiss'] as const)(
      'leaves a stack untouched after dialog %s',
      async (action) => {
        const container = makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0' });
        const wrapper = await mountContainersView([container]);
        const vm = wrapper.vm as any;
        vm.updateAllInGroup({ key: 'web-stack', containers: [container] });
        const dialog = useConfirmDialog();
        expect(dialog.visible.value).toBe(true);
        dialog[action]();
        expect(dialog.visible.value).toBe(false);
        expect(dialog.current.value).toBeNull();
        await dialog.accept();
        expect(mockApiUpdateBulk).not.toHaveBeenCalled();
        expect(vm.isContainerUpdateInProgress(container)).toBe(false);
        expect(vm.actionPending.size).toBe(0);
      },
    );

    it('marks the first grouped container as updating while the bulk request is in flight', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0', updateKind: 'major' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;
      let resolveBulkUpdate: (() => void) | undefined;
      mockApiUpdateBulk.mockImplementation(
        (containerIds: string[]) =>
          new Promise((resolve) => {
            resolveBulkUpdate = () =>
              resolve({
                message: 'Container update requests processed',
                accepted: containerIds.map((containerId) => ({
                  containerId,
                  containerName: containerId,
                  operationId: `op-${containerId}`,
                })),
                rejected: [],
              });
          }),
      );

      vm.groupByStack = true;
      vm.groupMembershipMap = { nginx: 'web-stack', redis: 'web-stack' };
      await flushPromises();

      vm.updateAllInGroup(vm.groupedContainers[0]);
      const pending = useConfirmDialog().accept();
      expect(vm.isContainerUpdateInProgress(containers[0])).toBe(true);

      resolveBulkUpdate?.();
      await pending;

      expect(vm.isContainerUpdateInProgress(containers[0])).toBe(true);
    });

    it('fetches groups when toggle is turned ON and map is empty', async () => {
      mockGetContainerGroups.mockResolvedValue([
        {
          name: 'my-stack',
          containers: [{ name: 'nginx', displayName: 'nginx' }],
          containerCount: 1,
          updatesAvailable: 0,
        },
      ]);
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      await flushPromises();

      expect(mockGetContainerGroups).toHaveBeenCalled();
      expect(vm.groupMembershipMap).toEqual({ nginx: 'my-stack' });
    });

    it('preserves stack grouping when containers are recreated with new IDs mid-update', async () => {
      // Regression: when a Docker action recreates a container it receives a new
      // container ID. Previously loadGroups() keyed the membership map only by ID,
      // so the post-recreate lookup (map[container.id] ?? map[container.name]) always
      // missed and the whole stack collapsed into __ungrouped__.
      const initialContainers = [
        makeContainer({ id: 'old-A', name: 'nginx-hooked' }),
        makeContainer({ id: 'old-B', name: 'redis-cache' }),
      ];
      mockGetContainerGroups.mockResolvedValue([
        {
          name: 'web-stack',
          containers: [
            { id: 'old-A', name: 'nginx-hooked', displayName: 'nginx-hooked' },
            { id: 'old-B', name: 'redis-cache', displayName: 'redis-cache' },
          ],
          containerCount: 2,
          updatesAvailable: 0,
        },
      ]);
      const wrapper = await mountContainersView(initialContainers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      await flushPromises();

      // Both containers should be grouped under web-stack initially
      let groups = vm.groupedContainers;
      expect(groups).toHaveLength(1);
      expect(groups[0].key).toBe('web-stack');
      expect(groups[0].containers).toHaveLength(2);

      // Simulate post-recreate: same names, brand-new IDs, groups API not re-called
      const recreatedContainers = [
        makeContainer({ id: 'new-A', name: 'nginx-hooked' }),
        makeContainer({ id: 'new-B', name: 'redis-cache' }),
      ];
      mockGetAllContainers.mockResolvedValue(recreatedContainers);
      vm.containers = recreatedContainers;
      await flushPromises();

      // Containers must still appear under web-stack via the name fallback
      groups = vm.groupedContainers;
      expect(groups).toHaveLength(1);
      expect(groups[0].key).toBe('web-stack');
      expect(groups[0].containers).toHaveLength(2);
    });

    it('keeps active bulk update rows in their stack when group reloads transiently omit stack members', async () => {
      const initialContainers = [
        makeContainer({ id: 'old-A', name: 'nginx-hooked' }),
        makeContainer({ id: 'old-B', name: 'redis-cache' }),
      ];
      mockGetContainerGroups.mockResolvedValueOnce([
        {
          name: 'web-stack',
          containers: [
            { id: 'old-A', name: 'nginx-hooked', displayName: 'nginx-hooked' },
            { id: 'old-B', name: 'redis-cache', displayName: 'redis-cache' },
          ],
          containerCount: 2,
          updatesAvailable: 0,
        },
      ]);
      const wrapper = await mountContainersView(initialContainers);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      await flushPromises();
      expect(vm.groupMembershipMap).toMatchObject({
        'old-A': 'web-stack',
        'old-B': 'web-stack',
        'nginx-hooked': 'web-stack',
        'redis-cache': 'web-stack',
      });

      const updatingContainers = [
        makeContainer({
          id: 'old-A',
          name: 'nginx-hooked',
          updateOperation: {
            id: 'op-a',
            status: 'in-progress',
            phase: 'pulling',
            updatedAt: '2026-05-04T12:00:00.000Z',
          },
        }),
        makeContainer({
          id: 'old-B',
          name: 'redis-cache',
          updateOperation: {
            id: 'op-b',
            status: 'queued',
            phase: 'queued',
            updatedAt: '2026-05-04T12:00:00.000Z',
          },
        }),
      ];
      mockGetAllContainers.mockResolvedValue(updatingContainers);
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(updatingContainers);
      mockGetContainerGroups.mockResolvedValueOnce([
        {
          name: 'web-stack',
          containers: [{ id: 'old-A', name: 'nginx-hooked', displayName: 'nginx-hooked' }],
          containerCount: 1,
          updatesAvailable: 0,
        },
      ]);

      await vm.loadContainers();
      await flushPromises();

      expect(vm.groupMembershipMap).toMatchObject({
        'old-A': 'web-stack',
        'old-B': 'web-stack',
        'nginx-hooked': 'web-stack',
        'redis-cache': 'web-stack',
      });
      const groups = vm.groupedContainers;
      expect(groups).toHaveLength(1);
      expect(groups[0].key).toBe('web-stack');
      expect(groups[0].containers.map((container: Container) => container.name)).toEqual([
        'nginx-hooked',
        'redis-cache',
      ]);
    });

    it('keeps accepted bulk update rows visible when live containers disappear during recreate', async () => {
      const nginx = makeContainer({
        id: 'c1',
        name: 'nginx-hooked',
        newTag: '1.26.0',
        updateKind: 'minor',
      });
      const redis = makeContainer({
        id: 'c2',
        name: 'redis-cache',
        newTag: '7.2.1',
        updateKind: 'patch',
      });
      const postgres = makeContainer({ id: 'c3', name: 'postgres-db' });
      const wrapper = await mountContainersView([nginx, redis, postgres]);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      vm.containerSortKey = 'kind';
      vm.containerSortAsc = false;
      vm.groupMembershipMap = {
        c1: 'web-stack',
        c2: 'web-stack',
        'nginx-hooked': 'web-stack',
        'redis-cache': 'web-stack',
        c3: 'db-stack',
        'postgres-db': 'db-stack',
      };
      await flushPromises();
      const initialWebOrder = vm.groupedContainers
        .find((group: { key: string }) => group.key === 'web-stack')
        ?.containers.map((container: Container) => container.name);

      const activeContainers = [
        makeContainer({
          id: 'c1',
          name: 'nginx-hooked',
          updateOperation: {
            id: 'op-c1',
            status: 'in-progress',
            phase: 'pulling',
            updatedAt: '2026-05-04T12:00:00.000Z',
          },
        }),
        makeContainer({
          id: 'c2',
          name: 'redis-cache',
          updateOperation: {
            id: 'op-c2',
            status: 'queued',
            phase: 'queued',
            updatedAt: '2026-05-04T12:00:00.000Z',
          },
        }),
        postgres,
      ];
      mockGetAllContainers.mockResolvedValue(activeContainers);
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(activeContainers);
      mockGetContainerGroups.mockResolvedValueOnce([
        {
          name: 'web-stack',
          containers: [
            { id: 'c1', name: 'nginx-hooked', displayName: 'nginx-hooked' },
            { id: 'c2', name: 'redis-cache', displayName: 'redis-cache' },
          ],
          containerCount: 2,
          updatesAvailable: 0,
        },
      ]);

      await vm.updateAllInGroup(
        vm.groupedContainers.find((group: { key: string }) => group.key === 'web-stack'),
      );
      await useConfirmDialog().accept();
      await flushPromises();
      expect(vm.actionPending.has('c1')).toBe(true);
      expect(vm.actionPending.has('c2')).toBe(true);

      vm.containers = [postgres];
      mockFilteredContainers.value = [postgres];
      await flushPromises();

      const webGroup = vm.renderGroups.find((group: { key: string }) => group.key === 'web-stack');
      expect(webGroup?.containers.map((container: Container) => container.name)).toEqual(
        initialWebOrder,
      );
    });
  });

  describe('container logs viewer integration', () => {
    it('renders compact log viewer in side-panel logs tab', async () => {
      const c = makeContainer();
      const wrapper = await mountContainersView([c]);
      mockSelectedContainer.value = c;
      mockDetailPanelOpen.value = true;
      mockActiveDetailTab.value = 'logs';
      await flushPromises();

      const logsStubs = wrapper.findAll('[data-test="container-logs-stub"]');
      expect(logsStubs.length).toBeGreaterThan(0);
      const compactStub = logsStubs.find(
        (stub) =>
          stub.attributes('data-id') === 'c1' &&
          stub.attributes('data-name') === 'nginx' &&
          stub.attributes('data-compact') === 'true',
      );
      expect(compactStub).toBeDefined();
    });
  });

  describe('coverage guards (view internals)', () => {
    it('reacts to route query changes after mount', async () => {
      const query = reactive({ q: 'nginx', filterKind: 'major', groupByStack: '' });
      mockRoute.query = query as unknown as Record<string, unknown>;
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      query.q = 'redis';
      query.filterKind = 'minor';
      query.groupByStack = 'true';
      await flushPromises();

      expect(mockFilterSearch.value).toBe('redis');
      expect(mockFilterKinds.value).toEqual(['minor']);
      expect(vm.groupByStack).toBe(true);
    });

    it('handles non-string filterKind query values', async () => {
      const wrapper = await mountContainersView([makeContainer()]);
      const vm = wrapper.vm as any;

      vm.applyFilterKindFromQuery(42);
      expect(mockFilterKinds.value).toEqual([]);
    });

    it('covers sort toggling and all sort-key comparator branches', async () => {
      const containers = [
        makeContainer({
          id: 'c1',
          name: 'Zulu',
          image: 'nginx',
          currentTag: '1.0.0',
          status: 'running',
          server: 'Local',
          registry: 'dockerhub',
          bouncer: 'safe',
          updateKind: null,
          softwareVersion: 'v1.0.0',
        }),
        makeContainer({
          id: 'c2',
          name: 'alpha',
          image: 'nginx',
          currentTag: '2.0.0',
          status: 'stopped',
          server: 'Remote',
          registry: 'ghcr',
          bouncer: 'mystery' as any,
          updateKind: 'major',
        }),
        makeContainer({
          id: 'c3',
          name: 'bravo',
          image: 'busybox',
          currentTag: '1.5.0',
          status: 'running',
          server: 'Remote',
          registry: 'custom',
          bouncer: 'mystery-2' as any,
          updateKind: null,
        }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      vm.tableActionStyle = 'buttons';
      vm.containerSortKey = 'name';
      vm.containerSortAsc = true;
      vm.toggleContainerSort('name');
      void vm.sortedContainers;
      vm.toggleContainerSort('image');
      vm.containerSortAsc = false;
      void vm.sortedContainers;

      for (const key of [
        'image',
        'status',
        'server',
        'registry',
        'bouncer',
        'kind',
        'version',
        'softwareVersion',
      ]) {
        vm.containerSortKey = key;
        void vm.sortedContainers;
      }

      vm.containerSortKey = 'bouncer';
      mockFilteredContainers.value = [containers[0], containers[1], containers[2]];
      void vm.sortedContainers;
      mockFilteredContainers.value = [containers[1], containers[2], containers[0]];
      void vm.sortedContainers;

      vm.containerSortKey = 'kind';
      mockFilteredContainers.value = [containers[0], containers[1], containers[2]];
      void vm.sortedContainers;
      mockFilteredContainers.value = [containers[1], containers[0], containers[2]];
      void vm.sortedContainers;

      vm.containerSortKey = '__unknown__';
      void vm.sortedContainers;

      expect(vm.containerSortKey).toBe('__unknown__');
    });

    it('renderGroups flat-mode reflects sortedContainers order, not raw displayContainers order', async () => {
      // Mount with two containers in reverse-alphabetical order so that the raw
      // array order does NOT match an ascending name sort.
      const zebra = makeContainer({ id: 'c-z', name: 'zebra' });
      const apple = makeContainer({ id: 'c-a', name: 'apple' });
      // filteredContainers returns them zebra-first (un-sorted)
      const wrapper = await mountContainersView(
        [zebra, apple],
        [
          { id: 'c-z', name: 'zebra', displayName: 'zebra' },
          { id: 'c-a', name: 'apple', displayName: 'apple' },
        ],
      );
      mockFilteredContainers.value = [zebra, apple];
      const vm = wrapper.vm as any;

      vm.containerSortKey = 'name';
      vm.containerSortAsc = true;
      await flushPromises();

      // Ascending name sort: apple before zebra
      expect(vm.renderGroups[0].containers.map((c: Container) => c.id)).toEqual(['c-a', 'c-z']);

      vm.containerSortAsc = false;
      await flushPromises();

      // Descending name sort: zebra before apple
      expect(vm.renderGroups[0].containers.map((c: Container) => c.id)).toEqual(['c-z', 'c-a']);
    });

    it('covers selected container sync/meta branches and ghost pending containers', async () => {
      const live = makeContainer({ id: 'c1', name: 'nginx' });
      const wrapper = await mountContainersView([live]);
      const vm = wrapper.vm as any;

      vm.selectedContainer = makeContainer({ id: 'ghost', name: 'ghost' });
      vm.syncSelectedContainerReference();

      vm.selectedContainer = null;
      expect(vm.selectedContainerMeta).toBeUndefined();

      vm.selectedContainer = live;
      vm.containerMetaMap = { c1: 'not-an-object' };
      expect(vm.selectedContainerMeta).toBeUndefined();

      const duplicateName = makeContainer({ id: 'c2', name: 'nginx', server: 'Remote' });
      vm.containers = [duplicateName, live];
      vm.selectedContainer = makeContainer({ id: 'c1', name: 'nginx' });
      vm.syncSelectedContainerReference();
      expect(vm.selectedContainer.id).toBe('c1');

      vm.actionPending = new Map([['ghost', makeContainer({ id: 'ghost', name: 'ghost' })]]);
      const names = vm.displayContainers.map((container: Container) => container.name);
      expect(names).toContain('ghost');
    });

    it('reloads containers when the SSE connection is re-established', async () => {
      await mountContainersView([makeContainer({ id: 'c1', name: 'nginx' })]);
      const callsBeforeReconnect = mockGetAllContainers.mock.calls.length;

      globalThis.dispatchEvent(new CustomEvent('dd:sse-connected'));
      await flushPromises();

      expect(mockGetAllContainers.mock.calls.length).toBeGreaterThan(callsBeforeReconnect);
    });

    it('reloads containers when dd:sse-resync-required fires', async () => {
      await mountContainersView([makeContainer({ id: 'c1', name: 'nginx' })]);
      const callsBeforeResync = mockGetAllContainers.mock.calls.length;

      globalThis.dispatchEvent(
        new CustomEvent('dd:sse-resync-required', { detail: { reason: 'boot-mismatch' } }),
      );
      await flushPromises();

      expect(mockGetAllContainers.mock.calls.length).toBeGreaterThan(callsBeforeResync);
    });

    it('covers loadGroups success/skip/error paths', async () => {
      const wrapper = await mountContainersView([makeContainer({ name: 'nginx' })]);
      const vm = wrapper.vm as any;

      mockGetContainerGroups.mockResolvedValueOnce([
        {
          name: 'stack-a',
          containers: [{ name: 'nginx' }],
          containerCount: 1,
          updatesAvailable: 0,
        },
        {
          name: '',
          containers: [{ name: 'redis', displayName: 'redis' }],
          containerCount: 1,
          updatesAvailable: 0,
        },
      ]);
      await vm.loadGroups();
      expect(vm.groupMembershipMap).toEqual({ nginx: 'stack-a' });
      // groupAssignedSizeMap is populated from the groups API response (only named groups)
      expect(vm.groupAssignedSizeMap).toEqual({ 'stack-a': 1 });

      mockGetContainerGroups.mockRejectedValueOnce(new Error('network'));
      await vm.loadGroups();
      expect(vm.groupMembershipMap).toEqual({});
      // groupAssignedSizeMap is reset to {} on error so stale sizes don't persist
      expect(vm.groupAssignedSizeMap).toEqual({});
    });

    it('keeps same-named containers in their own groups when ids differ', async () => {
      const datavaultNode = makeContainer({
        id: 'c1',
        name: 'tdarr_node',
        server: 'Datavault',
      });
      const datavaultHelper = makeContainer({
        id: 'c2',
        name: 'helper-datavault',
        server: 'Datavault',
      });
      const tmvaultNode = makeContainer({
        id: 'c3',
        name: 'tdarr_node',
        server: 'Tmvault',
      });
      const tmvaultHelper = makeContainer({
        id: 'c4',
        name: 'helper-tmvault',
        server: 'Tmvault',
      });

      mockGetContainerGroups.mockResolvedValue([
        {
          name: 'stack-a',
          containers: [
            { id: 'c1', name: 'tdarr_node', displayName: 'tdarr_node' },
            { id: 'c2', name: 'helper-datavault', displayName: 'helper-datavault' },
          ],
          containerCount: 2,
          updatesAvailable: 0,
        },
        {
          name: 'stack-b',
          containers: [
            { id: 'c3', name: 'tdarr_node', displayName: 'tdarr_node' },
            { id: 'c4', name: 'helper-tmvault', displayName: 'helper-tmvault' },
          ],
          containerCount: 2,
          updatesAvailable: 0,
        },
      ]);

      const wrapper = await mountContainersView([
        datavaultNode,
        datavaultHelper,
        tmvaultNode,
        tmvaultHelper,
      ]);
      const vm = wrapper.vm as any;

      vm.groupByStack = true;
      await flushPromises();

      expect(vm.groupedContainers).toHaveLength(2);
      expect(vm.groupedContainers[0].key).toBe('stack-a');
      expect(
        vm.groupedContainers[0].containers.map((container: Container) => container.id).sort(),
      ).toEqual(['c1', 'c2']);
      expect(vm.groupedContainers[1].key).toBe('stack-b');
      expect(
        vm.groupedContainers[1].containers.map((container: Container) => container.id).sort(),
      ).toEqual(['c3', 'c4']);
    });

    it('restores saved panel state from storage when container is present', async () => {
      const c = makeContainer({ id: 'c1', name: 'nginx' });
      mockDetailPanelStorageRead.mockReturnValue({
        name: 'nginx',
        tab: 'logs',
        panel: true,
        full: true,
        size: 'lg',
      });

      const wrapper = await mountContainersView([c]);
      const vm = wrapper.vm as any;
      vm.containers = [c];

      const mountedHooks = vm.$?.m as Array<() => void> | undefined;
      for (const hook of mountedHooks ?? []) hook();

      expect(vm.selectedContainer?.name).toBe('nginx');
      expect(vm.activeDetailTab).toBe('logs');
      expect(vm.detailPanelOpen).toBe(true);
      expect(vm.containerFullPage).toBe(true);
      expect(vm.panelSize).toBe('lg');
    });

    it('covers menu/global/sse handlers and registry fallback tooltip', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );
        const vm = wrapper.vm as any;

        const event = {
          currentTarget: {
            getBoundingClientRect: () => ({ bottom: 120, right: 400, left: 80 }),
          },
        } as unknown as MouseEvent;

        vm.toggleActionsMenu('nginx', event);
        expect(vm.openActionsMenu).toBe('nginx');
        vm.toggleActionsMenu('nginx', event);
        expect(vm.openActionsMenu).toBeNull();
        vm.toggleActionsMenu('nginx', event);
        expect(vm.actionsMenuStyle.top).toBe('124px');
        vm.closeActionsMenu();
        expect(vm.openActionsMenu).toBeNull();

        vm.openActionsMenu = 'nginx';
        document.dispatchEvent(new MouseEvent('click'));
        await flushPromises();
        expect(vm.openActionsMenu).toBeNull();

        vm.selectedContainer = null;
        globalThis.dispatchEvent(new Event('dd:sse-scan-completed'));
        await flushPromises();
        // dd:sse-connected triggers handleSseContainerChanged → loadContainers
        globalThis.dispatchEvent(new Event('dd:sse-connected'));
        await flushPromises();

        vm.selectedContainer = c;
        globalThis.dispatchEvent(new Event('dd:sse-scan-completed'));
        await flushPromises();
        globalThis.dispatchEvent(new Event('dd:sse-connected'));
        await flushPromises();
        expect(mockGetAllContainers.mock.calls.length).toBeGreaterThan(1);

        expect(vm.registryErrorTooltip(c)).toBe('Registry error');
      } finally {
        vi.useRealTimers();
      }
    });

    it('registryErrorTooltip uses enriched format when registry URL and error are both present', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryError: 'Request failed with status code 429',
        registryUrl: 'https://ghcr.io/v2',
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorTooltip(c)).toBe('ghcr.io: Request failed with status code 429');
    });

    it('registryErrorTooltip falls back to detail format when registry URL is absent', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryError: 'Request failed with status code 429',
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorTooltip(c)).toBe(
        'Registry error: Request failed with status code 429',
      );
    });

    it('registryErrorHost returns hostname from a fully-qualified registry URL', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryUrl: 'https://registry-1.docker.io/v2',
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorHost(c)).toBe('registry-1.docker.io');
    });

    it('registryErrorHost returns hostname from a protocol-less registry URL', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryUrl: 'my.private.registry:5000/v2',
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorHost(c)).toBe('my.private.registry');
    });

    it('registryErrorHost returns undefined when registry URL is absent', async () => {
      const c = makeContainer({ id: 'c1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorHost(c)).toBeUndefined();
    });

    it('registryErrorHost returns undefined for an unparseable URL string', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryUrl: ':::not-a-url:::',
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorHost(c)).toBeUndefined();
    });

    it('registryErrorHost returns undefined when URL parses but yields an empty hostname', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryUrl: 'file:///path/to/thing',
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorHost(c)).toBeUndefined();
    });

    it('registryErrorTooltip falls back to detail format when URL parses but yields an empty hostname', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryError: 'Request failed with status code 429',
        registryUrl: 'file:///path/to/thing',
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorTooltip(c)).toBe(
        'Registry error: Request failed with status code 429',
      );
    });

    it('registryErrorHost returns undefined when registryUrl is a non-string truthy value', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryUrl: 42 as unknown as string,
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorHost(c)).toBeUndefined();
    });

    it('registryErrorTooltip falls back to detail format when registryUrl is a non-string truthy value', async () => {
      const c = makeContainer({
        id: 'c1',
        name: 'nginx',
        registryError: 'Request failed with status code 429',
        registryUrl: 42 as unknown as string,
      } as any);
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;
      expect(vm.registryErrorTooltip(c)).toBe(
        'Registry error: Request failed with status code 429',
      );
    });

    it('actions menu flips up when trigger is near the bottom of the viewport', async () => {
      const c = makeContainer({ id: 'c1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;

      // bottom: 700, top: 680 → spaceBelow = 768 - 700 = 68 < 320 (ACTIONS_MENU_ESTIMATED_HEIGHT_PX)
      // spaceAbove = 680 > 68 → flip up
      // bottom style = 768 - 680 + 4 = 92px
      const event = {
        currentTarget: {
          getBoundingClientRect: () => ({ bottom: 700, top: 680, right: 400, left: 80 }),
        },
      } as unknown as MouseEvent;

      vm.toggleActionsMenu('nginx', event);
      expect(vm.openActionsMenu).toBe('nginx');
      expect(vm.actionsMenuStyle.bottom).toBe('92px');
      expect(vm.actionsMenuStyle.top).toBeUndefined();
    });

    it('global scroll closes the actions menu', async () => {
      const c = makeContainer({ id: 'c1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;

      vm.openActionsMenu = 'nginx';
      document.dispatchEvent(new Event('scroll', { bubbles: false }));
      await flushPromises();
      expect(vm.openActionsMenu).toBeNull();
    });

    it('global scroll is a no-op when nothing is open', async () => {
      const c = makeContainer({ id: 'c1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const vm = wrapper.vm as any;

      expect(vm.openActionsMenu).toBeNull();
      // Dispatching scroll when nothing is open should not throw or change state
      document.dispatchEvent(new Event('scroll', { bubbles: false }));
      await flushPromises();
      expect(vm.openActionsMenu).toBeNull();
    });

    it('scroll listener is removed on unmount', async () => {
      const c = makeContainer({ id: 'c1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      // Unmounting should call removeEventListener for the scroll handler without throwing
      expect(() => wrapper.unmount()).not.toThrow();
      // After unmount, dispatching scroll should not throw (listener is gone)
      expect(() => document.dispatchEvent(new Event('scroll', { bubbles: false }))).not.toThrow();
    });

    it('registers granular container lifecycle listeners and triggers load on connected', async () => {
      vi.useFakeTimers();
      const addEventListenerSpy = vi.spyOn(globalThis, 'addEventListener');
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );
        const vm = wrapper.vm as any;

        // Verify granular listeners are registered (replacing the old debounced container-changed listener)
        const addedListener = addEventListenerSpy.mock.calls.findLast(
          ([eventName]) => eventName === 'dd:sse-container-added',
        )?.[1] as EventListener | undefined;
        const updatedListener = addEventListenerSpy.mock.calls.findLast(
          ([eventName]) => eventName === 'dd:sse-container-updated',
        )?.[1] as EventListener | undefined;
        const removedListener = addEventListenerSpy.mock.calls.findLast(
          ([eventName]) => eventName === 'dd:sse-container-removed',
        )?.[1] as EventListener | undefined;
        const connectedListener = addEventListenerSpy.mock.calls.findLast(
          ([eventName]) => eventName === 'dd:sse-connected',
        )?.[1] as EventListener | undefined;

        expect(addedListener).toBeTypeOf('function');
        expect(updatedListener).toBeTypeOf('function');
        expect(removedListener).toBeTypeOf('function');
        expect(connectedListener).toBeTypeOf('function');

        // dd:sse-container-changed must NOT be registered (debounce machinery removed)
        const changedListener = addEventListenerSpy.mock.calls.findLast(
          ([eventName]) => eventName === 'dd:sse-container-changed',
        )?.[1] as EventListener | undefined;
        expect(changedListener).toBeUndefined();

        vm.groupByStack = true;
        vm.selectedContainer = c;
        await flushPromises();

        mockGetAllContainers.mockClear();
        mockGetContainerGroups.mockClear();
        mockGetContainerVulnerabilities.mockClear();
        mockGetContainerSbom.mockClear();

        // dd:sse-connected triggers handleSseContainerChanged → immediate loadContainers (no debounce)
        connectedListener?.(new Event('dd:sse-connected'));
        await flushPromises();

        expect(mockGetAllContainers).toHaveBeenCalledTimes(1);
        expect(mockGetContainerGroups).toHaveBeenCalledTimes(1);
        expect(mockGetContainerVulnerabilities).toHaveBeenCalledTimes(1);
        expect(mockGetContainerSbom).toHaveBeenCalledTimes(1);

        wrapper.unmount();
      } finally {
        addEventListenerSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('dd:sse-scan-completed does NOT call loadContainers (only security detail refresh)', async () => {
      vi.useFakeTimers();
      const addEventListenerSpy = vi.spyOn(globalThis, 'addEventListener');
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );
        const vm = wrapper.vm as any;
        const scanCompletedListener = addEventListenerSpy.mock.calls.findLast(
          ([eventName]) => eventName === 'dd:sse-scan-completed',
        )?.[1] as EventListener | undefined;

        expect(scanCompletedListener).toBeTypeOf('function');

        mockGetAllContainers.mockClear();
        mockGetContainerVulnerabilities.mockClear();

        // No selected container: scan-completed must NOT trigger loadContainers
        vm.selectedContainer = null;
        scanCompletedListener?.(new Event('dd:sse-scan-completed'));
        await flushPromises();
        vi.runAllTimers();
        await flushPromises();

        expect(mockGetAllContainers).not.toHaveBeenCalled();

        // With selected container: scan-completed still must NOT trigger loadContainers,
        // but SHOULD trigger loadDetailSecurityData (vulnerability/sbom refresh)
        vm.selectedContainer = c;
        mockGetAllContainers.mockClear();
        mockGetContainerVulnerabilities.mockClear();
        scanCompletedListener?.(new Event('dd:sse-scan-completed'));
        await flushPromises();
        vi.runAllTimers();
        await flushPromises();

        expect(mockGetAllContainers).not.toHaveBeenCalled();
        // loadDetailSecurityData should fire (vulnerability refresh is the legit side-effect)
        expect(mockGetContainerVulnerabilities).toHaveBeenCalled();

        wrapper.unmount();
      } finally {
        addEventListenerSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('update-operation-changed does NOT call loadContainers', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );

        mockGetAllContainers.mockClear();

        publishSse('update-operation-changed', {
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });
        await flushPromises();
        vi.runAllTimers();
        await flushPromises();

        expect(mockGetAllContainers).not.toHaveBeenCalled();

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it('dd:sse-connected triggers loadContainers immediately (no debounce)', async () => {
      vi.useFakeTimers();
      const addEventListenerSpy = vi.spyOn(globalThis, 'addEventListener');
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );
        const connectedListener = addEventListenerSpy.mock.calls.findLast(
          ([eventName]) => eventName === 'dd:sse-connected',
        )?.[1] as EventListener | undefined;

        expect(connectedListener).toBeTypeOf('function');

        mockGetAllContainers.mockClear();

        connectedListener?.(new Event('dd:sse-connected'));
        await flushPromises();
        // Fires immediately — no debounce timer needed
        expect(mockGetAllContainers).toHaveBeenCalledTimes(1);

        wrapper.unmount();
      } finally {
        addEventListenerSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('derives a held display update operation after raw terminal success', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );
        const vm = wrapper.vm as any;

        publishSse('update-operation-changed', {
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });

        const patched = vm.containers.find((c: any) => c.id === 'c1');
        expect(vm.isContainerUpdateInProgress(patched)).toBe(true);
        expect(
          vm.isContainerUpdateInProgress(vm.displayContainers.find((c: any) => c.id === 'c1')),
        ).toBe(true);

        vi.advanceTimersByTime(200);
        publishSse('update-operation-changed', {
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'succeeded',
          phase: 'succeeded',
        });

        const rawCleared = vm.containers.find((c: any) => c.id === 'c1');
        expect(vm.isContainerUpdateInProgress(rawCleared)).toBe(true);
        expect(vm.isContainerUpdateQueued(rawCleared)).toBe(false);
        expect(
          vm.isContainerUpdateInProgress(vm.displayContainers.find((c: any) => c.id === 'c1')),
        ).toBe(true);

        vm.containers = [makeContainer({ id: 'c1', name: 'nginx' })];
        await flushPromises();
        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(true);
        expect(
          vm.isContainerUpdateInProgress(vm.displayContainers.find((c: any) => c.id === 'c1')),
        ).toBe(true);

        vi.advanceTimersByTime(1499);
        await flushPromises();
        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(true);
        expect(
          vm.isContainerUpdateInProgress(vm.displayContainers.find((c: any) => c.id === 'c1')),
        ).toBe(true);

        vi.advanceTimersByTime(1);
        await flushPromises();

        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(false);
        expect(vm.isContainerUpdateQueued(vm.containers[0])).toBe(false);
        expect(
          vm.isContainerUpdateInProgress(vm.displayContainers.find((c: any) => c.id === 'c1')),
        ).toBe(false);

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    async function mountWithOperationListener() {
      const c = makeContainer({ id: 'c1', name: 'nginx' });
      const wrapper = await mountContainersView(
        [c],
        [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
      );
      const startUpdate = () =>
        publishSse('update-operation-changed', {
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });
      return { wrapper, vm: wrapper.vm as any, startUpdate };
    }

    it('keeps a container Updating across a list refresh while the store still has its operation', async () => {
      vi.useFakeTimers();
      const { wrapper, vm, startUpdate } = await mountWithOperationListener();
      try {
        startUpdate();
        mockStoreOperations.set('c1', {
          id: 'op-1',
          status: 'in-progress',
          phase: 'pulling',
          updatedAt: '2026-04-20T12:00:00.000Z',
        });

        // A refresh returns the row without any operation on it.
        await vm.loadContainers();
        await flushPromises();
        vi.advanceTimersByTime(5000);
        await flushPromises();

        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(true);
      } finally {
        wrapper.unmount();
        vi.useRealTimers();
      }
    });

    it('clears an SSE terminal missed during a disconnect within the settle window after reconcile', async () => {
      vi.useFakeTimers();
      const { wrapper, vm, startUpdate } = await mountWithOperationListener();
      try {
        startUpdate();
        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(true);

        // Reconnect: no terminal event ever arrived, the list shows no active
        // operation and the store no longer indexes one for the container.
        mockStoreOperations.delete('c1');
        await vm.loadContainers();
        await flushPromises();

        vi.advanceTimersByTime(1499);
        await flushPromises();
        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(true);

        vi.advanceTimersByTime(1);
        await flushPromises();
        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(false);
      } finally {
        wrapper.unmount();
        vi.useRealTimers();
      }
    });

    it('keeps the display hold for the settle window when the operation fails, then releases', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );
        const vm = wrapper.vm as any;

        publishSse('update-operation-changed', {
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });

        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(true);

        vi.advanceTimersByTime(200);
        publishSse('update-operation-changed', {
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'failed',
          phase: 'failed',
        });

        // Hold remains for the settle window so the row does not jump as the raw
        // operation is cleared; released on the terminal timer.
        expect(
          vm.isContainerUpdateInProgress(vm.displayContainers.find((c: any) => c.id === 'c1')),
        ).toBe(true);

        vi.advanceTimersByTime(1500);
        await flushPromises();
        expect(
          vm.isContainerUpdateInProgress(vm.displayContainers.find((c: any) => c.id === 'c1')),
        ).toBe(false);
        expect(vm.isContainerUpdateInProgress(vm.containers[0])).toBe(false);

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('containerIds query filter', () => {
    it('shows all containers when containerIds query param is absent', async () => {
      mockRoute.query = {};
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      expect(vm.filterContainerIds.size).toBe(0);
      expect(vm.displayContainers.map((c: Container) => c.id)).toEqual(
        expect.arrayContaining(['c1', 'c2']),
      );
    });

    it('filters displayContainers to matched IDs when containerIds query param is set', async () => {
      mockRoute.query = { containerIds: 'c1,c2' };
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
        makeContainer({ id: 'c3', name: 'postgres' }),
      ];
      mockFilteredContainers.value = containers;
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      expect(vm.filterContainerIds.size).toBe(2);
      const displayIds = vm.displayContainers.map((c: Container) => c.id);
      expect(displayIds).toContain('c1');
      expect(displayIds).toContain('c2');
      expect(displayIds).not.toContain('c3');
    });

    it('clearContainerIdsFilter empties the set and removes query param', async () => {
      mockRoute.query = { containerIds: 'c1' };
      const containers = [makeContainer({ id: 'c1', name: 'nginx' })];
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      expect(vm.filterContainerIds.size).toBe(1);

      vm.clearContainerIdsFilter();
      await flushPromises();

      expect(vm.filterContainerIds.size).toBe(0);
    });

    it('reacts to route query changes updating containerIds', async () => {
      const query = reactive({ containerIds: '' }) as Record<string, unknown>;
      mockRoute.query = query;
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      mockFilteredContainers.value = containers;
      const wrapper = await mountContainersView(containers);
      const vm = wrapper.vm as any;

      expect(vm.filterContainerIds.size).toBe(0);

      query.containerIds = 'c2';
      await flushPromises();

      expect(vm.filterContainerIds.size).toBe(1);
      expect(vm.filterContainerIds.has('c2')).toBe(true);
    });

    it('deep-link by containerIds bypasses active filters like Hide Pinned (#299)', async () => {
      // A directed deep-link (e.g. Security's "View in Containers") must always
      // show the linked container, even when Hide Pinned / kind / server filters
      // would otherwise hide it. Simulate Hide Pinned being active by shrinking
      // mockFilteredContainers to exclude the pinned row AFTER mount — the
      // deep-link still finds it because the id filter works from the raw
      // container list, not the pre-filtered one.
      mockRoute.query = { containerIds: 'pinned' };
      const containers = [
        makeContainer({
          id: 'pinned',
          name: 'grafana',
          currentTag: '12.3.2',
          tagPinned: true,
          newTag: '12.3.3',
        }),
        makeContainer({ id: 'other', name: 'nginx' }),
      ];
      const wrapper = await mountContainersView(containers);
      mockFilteredContainers.value = [containers[1]];
      await flushPromises();
      const vm = wrapper.vm as any;

      expect(vm.displayContainers.map((c: Container) => c.id)).toEqual(['pinned']);
    });
  });

  describe('sort stability during held update (fix #289)', () => {
    it('does not change sort position when status and updateKind flip mid-recreate', async () => {
      vi.useFakeTimers();
      try {
        // Two containers: nginx (minor, running) should sort BEFORE redis (patch, running) by kind
        const nginx = makeContainer({
          id: 'c1',
          name: 'nginx',
          updateKind: 'minor',
          status: 'running',
        });
        const redis = makeContainer({
          id: 'c2',
          name: 'redis',
          updateKind: 'patch',
          status: 'running',
        });
        const wrapper = await mountContainersView(
          [nginx, redis],
          [
            { id: 'c1', name: 'nginx', displayName: 'nginx' },
            { id: 'c2', name: 'redis', displayName: 'redis' },
          ],
        );
        const vm = wrapper.vm as any;

        // Set sort to 'kind' ascending (major=0, minor=1, patch=2)
        vm.containerSortKey = 'kind';
        vm.containerSortAsc = true;
        await flushPromises();

        const sortedBefore = vm.sortedContainers.map((c: any) => c.id);
        expect(sortedBefore[0]).toBe('c1'); // nginx (minor=1) before redis (patch=2)

        // nginx starts updating — captures sort snapshot
        publishSse('update-operation-changed', {
          operationId: 'op-nginx',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });

        // Simulate docker recreate window: nginx raw data flips to stopped + no updateKind
        vm.containers = [{ ...nginx, status: 'stopped', updateKind: null, newTag: null }, redis];
        mockFilteredContainers.value = vm.containers;
        await flushPromises();

        // sortedContainers must be stable — nginx should still be first because projection freezes sort fields
        const sortedDuring = vm.sortedContainers.map((c: any) => c.id);
        expect(sortedDuring[0]).toBe('c1');

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores natural sort order once the hold window expires', async () => {
      vi.useFakeTimers();
      try {
        const nginx = makeContainer({
          id: 'c1',
          name: 'nginx',
          updateKind: 'minor',
          status: 'running',
        });
        const redis = makeContainer({
          id: 'c2',
          name: 'redis',
          updateKind: 'patch',
          status: 'running',
        });
        const wrapper = await mountContainersView(
          [nginx, redis],
          [
            { id: 'c1', name: 'nginx', displayName: 'nginx' },
            { id: 'c2', name: 'redis', displayName: 'redis' },
          ],
        );
        const vm = wrapper.vm as any;

        vm.containerSortKey = 'kind';
        vm.containerSortAsc = true;
        await flushPromises();

        publishSse('update-operation-changed', {
          operationId: 'op-nginx',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });

        // Terminal succeeded — schedules release
        publishSse('update-operation-changed', {
          operationId: 'op-nginx',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'succeeded',
          phase: 'succeeded',
        });

        // After reload: nginx has no updateKind (already up-to-date); redis still has patch
        const nginxUpdated = { ...nginx, updateKind: null as null, newTag: null };
        vm.containers = [nginxUpdated, redis];
        mockFilteredContainers.value = vm.containers;
        await flushPromises();

        // During hold window, projected sort fields still keep nginx in position 0
        // (updateKind='minor' frozen), so sort order is unchanged
        expect(vm.sortedContainers[0].id).toBe('c1');

        // Advance past the hold window
        vi.advanceTimersByTime(1600);
        await flushPromises();

        // Now projection releases — nginx has no updateKind (sorts to 9), redis (patch=2) wins
        expect(vm.sortedContainers[0].id).toBe('c2');

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('reconciliation terminal hold release (fix #317 — missed terminal SSE)', () => {
    it('does not call getUpdateOperationById when reconciliation collapses a hold', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );

        // Primary SSE: in-progress — registers the hold
        publishSse('update-operation-changed', {
          operationId: 'op-fallback-317',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });

        const { getUpdateOperationById } = await import('@/services/container');
        const mockGetUpdateOp = getUpdateOperationById as ReturnType<typeof vi.fn>;
        mockGetUpdateOp.mockResolvedValue({
          id: 'op-fallback-317',
          status: 'succeeded',
          phase: 'succeeded',
          containerName: 'nginx',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        // Reload with the container having no active op (terminal SSE was missed)
        const { mapApiContainers } = await import('@/utils/container-mapper');
        const containerWithoutOp = makeContainer({
          id: 'c1',
          name: 'nginx',
        });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([containerWithoutOp]);
        mockGetAllContainers.mockResolvedValueOnce([
          { id: 'c1', name: 'nginx', displayName: 'nginx' },
        ]);
        await (wrapper.vm as any).loadContainers?.();
        await flushPromises();
        await flushPromises();

        // Reconciliation now only releases the display hold; completion toasts
        // and terminal state come from replayable dd:update-applied/failed events.
        expect(mockGetUpdateOp).not.toHaveBeenCalled();

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not fire toast.success via reconciliation when terminal SSE was not received', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );

        // Primary SSE: in-progress — registers the hold
        publishSse('update-operation-changed', {
          operationId: 'op-fallback-toast',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });

        const { getUpdateOperationById } = await import('@/services/container');
        (getUpdateOperationById as ReturnType<typeof vi.fn>).mockResolvedValue({
          id: 'op-fallback-toast',
          status: 'succeeded',
          phase: 'succeeded',
          containerName: 'nginx',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const { useToast } = await import('@/composables/useToast');
        const { toasts } = useToast();
        const maxIdBefore = Math.max(-1, ...toasts.value.map((t) => t.id));

        // Reload with the container having no active op (terminal SSE was missed)
        const { mapApiContainers } = await import('@/utils/container-mapper');
        const containerWithoutOp = makeContainer({
          id: 'c1',
          name: 'nginx',
        });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([containerWithoutOp]);
        mockGetAllContainers.mockResolvedValueOnce([
          { id: 'c1', name: 'nginx', displayName: 'nginx' },
        ]);
        await (wrapper.vm as any).loadContainers?.();
        await flushPromises();
        await flushPromises();
        vi.advanceTimersByTime(1500);
        await flushPromises();

        expect(toasts.value.filter((t) => t.id > maxIdBefore)).toHaveLength(0);

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps reconciliation toast-free after terminal operation events', async () => {
      vi.useFakeTimers();
      try {
        const c = makeContainer({ id: 'c1', name: 'nginx' });
        const wrapper = await mountContainersView(
          [c],
          [{ id: 'c1', name: 'nginx', displayName: 'nginx' }],
        );

        // Primary SSE: in-progress
        publishSse('update-operation-changed', {
          operationId: 'op-dedup-317',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });

        const { useToast } = await import('@/composables/useToast');
        const { toasts } = useToast();
        const maxIdBefore = Math.max(-1, ...toasts.value.map((t) => t.id));

        // Primary operation SSE: terminal succeeded — releases the hold only.
        publishSse('update-operation-changed', {
          operationId: 'op-dedup-317',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'succeeded',
          phase: 'succeeded',
        });

        vi.advanceTimersByTime(1500);
        await flushPromises();

        expect(toasts.value.filter((t) => t.id > maxIdBefore)).toHaveLength(0);

        // Now trigger reconciliation as if the next list reload saw no active op.
        // It should remain toast-free because the canonical completion event owns
        // user feedback.
        const { getUpdateOperationById } = await import('@/services/container');
        (getUpdateOperationById as ReturnType<typeof vi.fn>).mockResolvedValue({
          id: 'op-dedup-317',
          status: 'succeeded',
          phase: 'succeeded',
          containerName: 'nginx',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const { mapApiContainers } = await import('@/utils/container-mapper');
        const containerWithoutOp = makeContainer({
          id: 'c1',
          name: 'nginx',
        });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([containerWithoutOp]);
        mockGetAllContainers.mockResolvedValueOnce([
          { id: 'c1', name: 'nginx', displayName: 'nginx' },
        ]);
        await (wrapper.vm as any).loadContainers?.();

        await flushPromises();
        await flushPromises();
        vi.advanceTimersByTime(1500);
        await flushPromises();

        expect(toasts.value.filter((t) => t.id > maxIdBefore)).toHaveLength(0);

        wrapper.unmount();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
