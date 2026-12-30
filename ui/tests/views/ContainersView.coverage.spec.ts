import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, defineComponent, ref } from 'vue';
import ContainerGroupDialog from '@/components/containers/ContainerGroupDialog.vue';
import { preferences } from '@/preferences/store';
import type { Container } from '@/types/container';
import ContainersView from '@/views/ContainersView.vue';
import { mountWithPlugins } from '../helpers/mount';

const { mockRoute, mockRouterReplace } = vi.hoisted(() => ({
  mockRoute: {
    name: 'containers',
    path: '/containers',
    params: {} as Record<string, unknown>,
    query: {} as Record<string, unknown>,
  },
  mockRouterReplace: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({
    replace: mockRouterReplace,
  }),
}));

vi.mock('@/composables/useServerFeatures', () => ({
  useServerFeatures: () => ({
    featureFlags: computed(() => ({ containeractions: true })),
    containerActionsEnabled: computed(() => true),
    deleteEnabled: computed(() => true),
    loaded: computed(() => true),
    loading: computed(() => false),
    error: computed(() => null),
    loadServerFeatures: vi.fn().mockResolvedValue(undefined),
    isFeatureEnabled: (name: string) => name.toLowerCase() === 'containeractions',
    containerActionsDisabledReason: computed(
      () => 'Container actions disabled by server configuration',
    ),
  }),
}));

vi.mock('@/services/agent', () => ({
  getAgents: vi.fn().mockResolvedValue([]),
  getAgentRoster: vi.fn().mockResolvedValue([]),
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
      seedFromContainerList: vi.fn(),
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

const mockFilteredContainers = ref<Container[]>([]);
const mockFilterSearch = ref('');
const mockFilterStatus = ref('all');
const mockFilterRegistry = ref('all');
const mockFilterBouncer = ref('all');
const mockFilterServer = ref('all');
const mockFilterKinds = ref<string[]>([]);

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
      filterStack: ref(''),
      filterNetwork: ref(''),
      filterNetworkScope: ref(''),
      setNetworkFilter: vi.fn(),
      filterKinds: mockFilterKinds,
      filterHidePinned: ref(false),
      showFilters: ref(false),
      activeFilterCount: ref(0),
      filteredContainers: mockFilteredContainers,
      clearFilters: vi.fn(),
    })),
  };
});

const mockIsMobile = ref(false);
const mockWindowNarrow = ref(false);
const mockWindowWidth = ref(1440);

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: vi.fn(() => ({
    isMobile: mockIsMobile,
    windowNarrow: mockWindowNarrow,
    windowWidth: mockWindowWidth,
  })),
}));

vi.mock('@/composables/useColumnVisibility', () => ({
  useColumnVisibility: vi.fn(() => ({
    allColumns: [
      { key: 'icon', label: '', align: 'text-center', required: true },
      { key: 'name', label: 'Container', align: 'text-left', required: true },
    ],
    visibleColumns: ref(new Set(['icon', 'name'])),
    autoHiddenColumns: computed(() => []),
    hiddenColumnKeys: computed(() => []),
    toggleColumn: vi.fn(),
    resetColumns: vi.fn(),
  })),
}));

vi.mock('@/composables/useLogViewerBehavior', () => ({
  useLogViewport: () => ({
    logContainer: ref(null),
    scrollBlocked: ref(false),
    scrollToBottom: vi.fn(),
    handleLogScroll: vi.fn(),
    resumeAutoScroll: vi.fn(),
  }),
  useAutoFetchLogs: () => ({ autoFetchInterval: ref(0) }),
  LOG_AUTO_FETCH_INTERVALS: [{ label: 'Off', value: 0 }],
}));

const mockSelectedContainer = ref<Container | null>(null);
const mockDetailPanelOpen = ref(false);
const mockPanelSize = ref<'sm' | 'md' | 'lg'>('sm');
const mockClosePanel = vi.fn();

vi.mock('@/composables/useDetailPanel', () => ({
  useDetailPanel: vi.fn(() => ({
    selectedContainer: mockSelectedContainer,
    detailPanelOpen: mockDetailPanelOpen,
    activeDetailTab: ref('overview'),
    panelSize: mockPanelSize,
    containerFullPage: ref(false),
    panelFlex: computed(() => '0 0 30%'),
    detailTabs: [{ id: 'overview', label: 'Overview', icon: 'info' }],
    selectContainer: vi.fn(),
    openFullPage: vi.fn(),
    closeFullPage: vi.fn(),
    closePanel: mockClosePanel,
  })),
  useDetailPanelStorage: vi.fn(() => ({
    read: vi.fn(() => null),
    write: vi.fn(),
    remove: vi.fn(),
  })),
}));

const childStubs = {
  DataViewLayout: defineComponent({
    emits: ['content-width'],
    template: '<div class="data-view-layout"><slot /><slot name="panel" /></div>',
  }),
  DataFilterBar: defineComponent({
    template: '<div class="data-filter-bar" />',
  }),
  DataTable: defineComponent({
    props: ['rows', 'rowKey'],
    template: '<div class="data-table" />',
  }),
  DetailPanel: {
    template: '<div class="detail-panel"><slot name="header" /><slot /></div>',
    props: ['open', 'isMobile', 'size', 'showSizeControls', 'showFullPage'],
  },
  EmptyState: { template: '<div class="empty-state" />', props: ['icon', 'message', 'showClear'] },
};

import { getAllContainers, getContainerGroups } from '@/services/container';

const mockGetAllContainers = getAllContainers as ReturnType<typeof vi.fn>;
const mockGetContainerGroups = getContainerGroups as ReturnType<typeof vi.fn>;
const mountedWrappers: Array<{ unmount: () => void }> = [];

function makeContainer(overrides: Record<string, any> = {}): Container {
  const name = overrides.name ?? 'nginx';
  return {
    id: 'c1',
    identityKey: `::Local::${name}`,
    name,
    image: 'nginx',
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  } as Container;
}

async function mountView(containers: Container[] = [], apiContainers?: any[]) {
  mockGetAllContainers.mockResolvedValue(
    apiContainers ?? containers.map((c) => ({ ...c, displayName: c.name })),
  );
  const { mapApiContainers } = await import('@/utils/container-mapper');
  (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(containers);
  mockFilteredContainers.value = containers;
  mockSelectedContainer.value = null;

  const wrapper = mountWithPlugins(ContainersView, {
    global: { stubs: childStubs },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

async function setMappedContainers(containers: Container[]) {
  const { mapApiContainers } = await import('@/utils/container-mapper');
  (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(containers);
  mockGetAllContainers.mockResolvedValue(containers.map((c) => ({ ...c, displayName: c.name })));
}

describe('ContainersView coverage', () => {
  beforeEach(async () => {
    // The operation display hold is a store; the operations store stand-in above has none.
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mockStoreOperations.clear();
    mockRouterReplace.mockResolvedValue(undefined);
    mockIsMobile.value = false;
    mockWindowNarrow.value = false;
    mockWindowWidth.value = 1440;
    mockDetailPanelOpen.value = false;
    mockPanelSize.value = 'sm';
    mockGetContainerGroups.mockResolvedValue([]);
    mockFilteredContainers.value = [];
    mockFilterSearch.value = '';
    mockFilterStatus.value = 'all';
    mockFilterRegistry.value = 'all';
    mockFilterBouncer.value = 'all';
    mockFilterServer.value = 'all';
    mockFilterKinds.value = [];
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
      mountedWrappers.pop()?.unmount();
    }
  });

  describe('lookup maps from the API list', () => {
    it('indexes by id and by unique display name, and skips rows it cannot key', async () => {
      const wrapper = await mountView(
        [makeContainer({ id: 'a' })],
        [
          { id: 'a', name: 'dup' },
          { id: 'b', name: 'dup' },
          { id: 'c' },
          { name: 'orphan' },
          { id: 7, name: 'seven' },
          { id: 'd', name: 42 },
          { id: 'e', displayName: '   ', name: 'eee' },
          { id: 'f', displayName: 'Pretty', name: 'ff' },
        ],
      );
      const vm = wrapper.vm as any;

      expect(Object.keys(vm.containerIdMap).sort()).toEqual(
        ['Pretty', 'a', 'b', 'c', 'd', 'e', 'eee', 'f'].sort(),
      );
      expect(vm.containerIdMap.Pretty).toBe('f');
      expect(vm.containerIdMap.eee).toBe('e');
      expect(vm.containerMetaMap.dup).toBeUndefined();
      expect(vm.containerMetaMap.orphan).toBeUndefined();
      expect(vm.containerMetaMap.c).toEqual({ id: 'c' });
    });
  });

  describe('reloading the container list', () => {
    it('tracks rows that have no server or registry in the change fingerprint', async () => {
      const wrapper = await mountView([
        makeContainer({ id: 'a', name: 'bare', server: undefined, registry: undefined }),
      ]);
      const vm = wrapper.vm as any;
      const first = vm.containers;

      await vm.loadContainers();
      expect(vm.containers).toBe(first);

      await setMappedContainers([
        makeContainer({ id: 'a', name: 'bare', server: undefined, registry: 'ghcr' }),
      ]);
      await vm.loadContainers();
      expect(vm.containers).not.toBe(first);
      expect(vm.containers[0].registry).toBe('ghcr');
    });

    it('carries the last update failure onto the reloaded rows that match by id or by name', async () => {
      const wrapper = await mountView([
        makeContainer({ id: 'a', name: 'alpha' }),
        makeContainer({ id: '', name: 'beta' }),
        makeContainer({ id: 'gamma-id', name: '' }),
        makeContainer({ id: 'd', name: 'delta' }),
      ]);
      const vm = wrapper.vm as any;
      const [alpha, beta, gamma] = vm.containers;
      alpha.lastUpdateFailureReason = 'pull failed';
      alpha.lastUpdateFailureAt = 111;
      beta.lastUpdateFailureReason = 'beta failed';
      gamma.lastUpdateFailureAt = 333;

      await setMappedContainers([
        makeContainer({ id: 'a', name: 'alpha', newTag: '2.0.0' }),
        makeContainer({ id: '', name: 'beta', newTag: '2.0.0' }),
        makeContainer({ id: 'gamma-id', name: '', newTag: '2.0.0' }),
        makeContainer({ id: 'd', name: 'delta', newTag: '2.0.0' }),
        makeContainer({ id: 'new', name: 'newcomer', newTag: '2.0.0' }),
      ]);
      await vm.loadContainers();

      const byName = (name: string) => vm.containers.find((c: Container) => c.name === name);
      expect(byName('alpha')).toMatchObject({
        lastUpdateFailureReason: 'pull failed',
        lastUpdateFailureAt: 111,
      });
      expect(byName('beta').lastUpdateFailureReason).toBe('beta failed');
      expect(byName('beta').lastUpdateFailureAt).toBeUndefined();
      expect(vm.containers.find((c: Container) => c.id === 'gamma-id').lastUpdateFailureAt).toBe(
        333,
      );
      expect(byName('delta').lastUpdateFailureReason).toBeUndefined();
      expect(byName('newcomer').lastUpdateFailureReason).toBeUndefined();
    });

    it('rethrows a failed reload when the caller asks for it, after recording the error', async () => {
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;

      mockGetAllContainers.mockRejectedValueOnce(new Error('registry down'));
      await expect(vm.loadContainers(true)).rejects.toThrow('registry down');
      expect(vm.error).toBe('registry down');
      expect(vm.loading).toBe(false);

      mockGetAllContainers.mockRejectedValueOnce(new Error('still down'));
      await expect(vm.loadContainers()).resolves.toBeUndefined();
      expect(vm.error).toBe('still down');
    });

    it('collapses back-to-back post-terminal reloads into one', async () => {
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;
      vi.useFakeTimers();
      try {
        mockGetAllContainers.mockClear();
        vm.schedulePostTerminalReload();
        await vi.advanceTimersByTimeAsync(2000);
        vm.schedulePostTerminalReload();
        await vi.advanceTimersByTimeAsync(2000);
        expect(mockGetAllContainers).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1100);
        expect(mockGetAllContainers).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('selected container follows reloads', () => {
    it('re-points an id-less selection at the reloaded row with the same name', async () => {
      const wrapper = await mountView([makeContainer({ id: 'c1', name: 'nginx' })]);
      const vm = wrapper.vm as any;
      mockSelectedContainer.value = makeContainer({ id: '', name: 'nginx' });

      await setMappedContainers([makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0' })]);
      await vm.loadContainers();

      expect(mockSelectedContainer.value?.id).toBe('c1');
      expect(mockSelectedContainer.value?.newTag).toBe('2.0.0');
    });

    it('closes the panel when a selection with neither id nor name has nothing to match', async () => {
      const wrapper = await mountView([makeContainer({ id: 'c1', name: 'nginx' })]);
      const vm = wrapper.vm as any;
      const anonymous = makeContainer({ id: '', name: '' });
      mockSelectedContainer.value = anonymous;
      mockClosePanel.mockClear();

      await setMappedContainers([makeContainer({ id: 'c1', name: 'nginx', newTag: '2.0.0' })]);
      await vm.loadContainers();

      expect(mockSelectedContainer.value).toEqual(anonymous);
      expect(mockClosePanel).toHaveBeenCalled();
    });
  });

  describe('route query handling', () => {
    it('uses the first containerIds entry from an array query and ignores non-string values', async () => {
      mockRoute.query = { containerIds: ['c1', 'c2'] };
      let wrapper = await mountView([makeContainer({ id: 'c1' }), makeContainer({ id: 'c2' })]);
      expect([...(wrapper.vm as any).filterContainerIds]).toEqual(['c1']);
      wrapper.unmount();
      mountedWrappers.pop();

      mockRoute.query = { containerIds: 5 };
      wrapper = await mountView([makeContainer({ id: 'c1' })]);
      expect((wrapper.vm as any).filterContainerIds.size).toBe(0);
    });

    it.each([
      ['newest-first', 'imageAge', false],
      ['server', 'server', true],
      ['bogus-desc', 'name', true],
      ['bogus', 'name', true],
    ])('reads sort=%s as %s (asc=%s)', async (sort, key, asc) => {
      mockRoute.query = { sort };
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;
      expect(vm.containerSortKey).toBe(key);
      expect(vm.containerSortAsc).toBe(asc);
    });

    it('clears the kind selection when the query value is empty', async () => {
      mockRoute.query = { filterKind: '' };
      await mountView([makeContainer()]);
      expect(mockFilterKinds.value).toEqual([]);
    });

    it('applies the status, registry, bouncer and host filters from the query', async () => {
      mockRoute.query = {
        filterStatus: 'running',
        filterRegistry: 'ghcr',
        filterBouncer: 'blocked',
        filterServer: 'Local',
      };
      await mountView([makeContainer()]);
      expect(mockFilterStatus.value).toBe('running');
      expect(mockFilterRegistry.value).toBe('ghcr');
      expect(mockFilterBouncer.value).toBe('blocked');
      expect(mockFilterServer.value).toBe('Local');
    });

    it('supersedes an in-flight search when typing returns to the original URL', async () => {
      mockRoute.query = { q: 'nginx' };
      await mountView([makeContainer()]);
      const pending = Promise.withResolvers<void>();
      mockRouterReplace.mockReturnValueOnce(pending.promise);
      mockFilterSearch.value = 'nginx s';
      await flushPromises();
      expect(mockRouterReplace).toHaveBeenLastCalledWith({ query: { q: 'nginx s' } });
      mockFilterSearch.value = 'nginx';
      await flushPromises();
      expect(mockRouterReplace).toHaveBeenLastCalledWith({ query: { q: 'nginx' } });
      pending.resolve();
      await flushPromises();
    });

    it('preserves free text and the other filters in a shared URL after removing one filter', async () => {
      mockRoute.query = {
        q: 'nginx:alpine',
        filterStatus: 'running',
        filterServer: 'edge 1',
        filterRegistry: 'ghcr',
        filterKind: 'minor,patch',
      };
      await mountView([makeContainer()]);

      expect(mockFilterSearch.value).toBe('nginx:alpine');
      expect(mockFilterStatus.value).toBe('running');
      expect(mockFilterServer.value).toBe('edge 1');
      expect(mockFilterRegistry.value).toBe('ghcr');
      expect(mockFilterKinds.value).toEqual(['minor', 'patch']);

      mockFilterStatus.value = 'all';
      await flushPromises();

      expect(mockRouterReplace.mock.calls.at(-1)?.[0]).toEqual({
        query: {
          q: 'nginx:alpine',
          filterServer: 'edge 1',
          filterRegistry: 'ghcr',
          filterKind: 'minor,patch',
        },
      });
    });

    it('falls back to all for empty status, registry, bouncer and host query values', async () => {
      mockRoute.query = {
        filterStatus: '',
        filterRegistry: '',
        filterBouncer: '',
        filterServer: '',
      };
      await mountView([makeContainer()]);
      expect(mockFilterStatus.value).toBe('all');
      expect(mockFilterRegistry.value).toBe('all');
      expect(mockFilterBouncer.value).toBe('all');
      expect(mockFilterServer.value).toBe('all');
    });

    it('drops non-string query values and keeps a containerIds filter when syncing the URL', async () => {
      mockRoute.query = { weird: 5, keep: 'yes', containerIds: 'c1' };
      await mountView([makeContainer({ id: 'c1' })]);

      mockFilterStatus.value = 'running';
      await flushPromises();

      expect(mockRouterReplace.mock.calls.at(-1)?.[0]).toEqual({
        query: { keep: 'yes', containerIds: 'c1', filterStatus: 'running' },
      });
    });

    it('writes the image-age sort into the URL as oldest-first and newest-first', async () => {
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;

      vm.containerSortKey = 'imageAge';
      await flushPromises();
      expect(mockRouterReplace.mock.calls.at(-1)?.[0]).toEqual({ query: { sort: 'oldest-first' } });

      vm.containerSortAsc = false;
      await flushPromises();
      expect(mockRouterReplace.mock.calls.at(-1)?.[0]).toEqual({ query: { sort: 'newest-first' } });
    });
  });

  describe('image-age sorting', () => {
    const rows = () => [
      makeContainer({ id: 'new', name: 'new', imageCreated: '2024-06-01T00:00:00Z' }),
      makeContainer({ id: 'nodate-1', name: 'nodate-1' }),
      makeContainer({ id: 'old', name: 'old', imageCreated: '2020-01-01T00:00:00Z' }),
      makeContainer({ id: 'nodate-2', name: 'nodate-2' }),
      makeContainer({ id: 'same', name: 'same', imageCreated: '2024-06-01T00:00:00Z' }),
    ];

    it('lists undated rows first, then oldest to newest, in oldest-first order', async () => {
      mockRoute.query = { sort: 'oldest-first' };
      const wrapper = await mountView(rows());
      const names = (wrapper.vm as any).sortedContainers.map((c: Container) => c.name);
      expect(names.slice(0, 2).sort()).toEqual(['nodate-1', 'nodate-2']);
      expect(names.slice(2)).toEqual(['old', 'new', 'same']);
    });

    it('reverses that order for newest-first', async () => {
      mockRoute.query = { sort: 'newest-first' };
      const wrapper = await mountView(rows());
      const names = (wrapper.vm as any).sortedContainers.map((c: Container) => c.name);
      expect(names.slice(0, 2)).toEqual(['new', 'same']);
      expect(names[2]).toBe('old');
      expect(names.slice(3).sort()).toEqual(['nodate-1', 'nodate-2']);
    });
  });

  describe('manual stack groups', () => {
    it('ignores a save or clear from the dialog when no container is being edited', async () => {
      const wrapper = await mountView([makeContainer({ identityKey: 'a::w::nginx' })]);
      const vm = wrapper.vm as any;
      const dialog = wrapper.findComponent(ContainerGroupDialog);

      dialog.vm.$emit('save', 'edge');
      dialog.vm.$emit('clear');
      await flushPromises();

      expect(vm.groupByStack).toBe(false);
      expect(preferences.containers.manualGroups).toEqual({});
    });

    it('closes the dialog without storing a blank group name', async () => {
      const container = makeContainer({ identityKey: 'a::w::nginx' });
      const wrapper = await mountView([container]);
      const vm = wrapper.vm as any;

      vm.openContainerGroupDialog(container);
      wrapper.findComponent(ContainerGroupDialog).vm.$emit('save', '   ');
      await flushPromises();

      expect(preferences.containers.manualGroups).toEqual({});
      expect(vm.containerGroupDialog).toBeNull();
    });

    it('treats a container with neither id nor name as having no group to set or clear', async () => {
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;
      const anonymous = makeContainer({ id: '', name: '', identityKey: '' });

      expect(vm.getContainerManualGroup(anonymous)).toBeUndefined();
      vm.setContainerManualGroup(anonymous, 'edge');
      vm.clearContainerManualGroup(anonymous);
      expect(preferences.containers.manualGroups).toEqual({});
    });

    it('leaves other overrides alone when clearing a container that has none', async () => {
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;
      preferences.containers.manualGroups = { 'other::key': 'edge' };

      vm.clearContainerManualGroup(makeContainer({ identityKey: 'a::w::nginx' }));
      expect(preferences.containers.manualGroups).toEqual({ 'other::key': 'edge' });
    });
  });

  describe('stack membership while rows update', () => {
    it('keeps pending and updating rows in their stack across a group reload', async () => {
      const wrapper = await mountView([
        makeContainer({ id: 'old-A', name: 'nginx' }),
        makeContainer({ id: 'old-B', name: 'redis' }),
        makeContainer({ id: 'fresh', name: 'fresh' }),
      ]);
      const vm = wrapper.vm as any;
      mockGetContainerGroups.mockResolvedValueOnce([
        {
          name: 'web',
          containers: [
            { id: 'old-A', name: 'nginx' },
            { id: 'old-B', name: 'redis' },
            { id: 'blank-id-row', name: 'blank' },
            { id: 'idonly', displayName: 'idonly-display' },
            { id: 'no-name' },
          ],
        },
        { name: '', containers: [{ id: 'nameless-group-member' }] },
      ]);
      await vm.loadGroups();
      expect(vm.groupMembershipMap.blank).toBe('web');
      expect(vm.groupMembershipMap['idonly-display']).toBe('web');
      expect(vm.groupMembershipMap['no-name']).toBe('web');
      expect(vm.groupMembershipMap['nameless-group-member']).toBeUndefined();

      // 'fresh' is mid-update but never belonged to a stack, so it stays ungrouped.
      mockStoreOperations.set('fresh', { id: 'op-fresh', status: 'in-progress' });
      vm.actionPending = new Map([
        ['p1', makeContainer({ id: 'new-A', name: 'nginx' })],
        ['p2', makeContainer({ id: 'ghost', name: 'ghost' })],
        ['p3', makeContainer({ id: 'old-B', name: 'redis' })],
        ['p4', makeContainer({ id: '', name: 'blank' })],
        ['p5', makeContainer({ id: 'idonly', name: '' })],
      ]);
      mockGetContainerGroups.mockResolvedValueOnce([
        { name: 'web', containers: [{ id: 'old-B', name: 'redis' }] },
      ]);
      await vm.loadGroups();

      expect(vm.groupMembershipMap).toMatchObject({
        'old-B': 'web',
        redis: 'web',
        // Resolved by name, since the recreated container has a new id.
        'new-A': 'web',
        nginx: 'web',
        blank: 'web',
        idonly: 'web',
      });
      expect(vm.groupMembershipMap.ghost).toBeUndefined();
      expect(vm.groupMembershipMap.fresh).toBeUndefined();
      expect(vm.groupMembershipMap['']).toBeUndefined();
    });

    it('falls back to an empty membership map when the groups request fails', async () => {
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;
      mockGetContainerGroups.mockRejectedValueOnce(new Error('nope'));
      await vm.loadGroups();
      expect(vm.groupMembershipMap).toEqual({});
      expect(vm.groupAssignedSizeMap).toEqual({});
    });
  });

  describe('layout fallbacks', () => {
    it('estimates the content width without a sidebar on mobile', async () => {
      mockIsMobile.value = true;
      const wrapper = await mountView([makeContainer()]);
      expect((wrapper.vm as any).availableContentWidth).toBe(1440 - 48);
    });

    it('uses the narrow sidebar width when the sidebar is collapsed', async () => {
      preferences.layout.sidebarCollapsed = true;
      const wrapper = await mountView([makeContainer()]);
      expect((wrapper.vm as any).availableContentWidth).toBe(1440 - 56 - 48);
    });

    it('subtracts the open detail panel width from the estimate', async () => {
      mockDetailPanelOpen.value = true;
      mockPanelSize.value = 'md';
      const wrapper = await mountView([makeContainer()]);
      expect((wrapper.vm as any).availableContentWidth).toBe(1440 - 240 - 48 - 560);
    });

    it('anchors a popover from the left edge when asked to', async () => {
      const wrapper = await mountView([makeContainer()]);
      const vm = wrapper.vm as any;
      const rect = new DOMRect(10, 20, 30, 40);

      expect(vm.buildPopoverStyle(rect, { left: 15 }, 100)).toEqual({
        position: 'fixed',
        top: `${rect.bottom + 4}px`,
        left: '15px',
      });
      expect(vm.buildPopoverStyle(rect, { right: 25 }, 100)).toMatchObject({ right: '25px' });
    });
  });
});
