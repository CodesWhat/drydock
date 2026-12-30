import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, getActivePinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import DataTable from '@/components/DataTable.vue';
import { useToast } from '@/composables/useToast';
import { DASHBOARD_LAYOUT_BREAKPOINTS, type PersistedLayoutItem } from '@/preferences/schema';
import type { GpuView } from '@/services/gpu';
import { useEventStreamStore } from '@/stores/eventStream';
import { useOperationStore } from '@/stores/operations';
import type { Container } from '@/types/container';
import DashboardView from '@/views/DashboardView.vue';
import DashboardGrid from '@/views/dashboard/components/DashboardGrid.vue';
import {
  clampDashboardScroll,
  computeDashboardDragScrollDelta,
} from '@/views/dashboard/dashboardDragAutoScroll';
import { mountWithPlugins } from '../helpers/mount';
import { seedOperation } from '../helpers/operations';

const dashboardViewSource = readFileSync(
  resolve(__dirname, '../../src/views/DashboardView.vue'),
  'utf-8',
);

const {
  mockRouterPush,
  mockBuildDashboardContainerMetrics,
  mockUpdateContainer,
  mockUpdateContainers,
} = vi.hoisted(() => ({
  mockRouterPush: vi.fn(),
  mockBuildDashboardContainerMetrics: vi.fn(),
  mockUpdateContainer: vi.fn(),
  mockUpdateContainers: vi.fn(),
}));
const mockUpdateMode = ref<'notify' | 'manual' | 'auto'>('manual');

const gpuView = ref<GpuView>();

vi.mock('@/composables/useGpuMonitoring', () => ({
  useGpuMonitoring: () => ({ view: gpuView }),
}));

const gpuSnapshot: GpuView = {
  data: [],
  sources: [
    {
      watcher: 'local',
      agent: null,
      name: 'local',
      status: 'ok',
      error: null,
      lastSuccessAt: null,
      gpuCount: 0,
      containerCount: 0,
    },
  ],
  unmatched: [],
  historyVersion: 1,
};

function gpuSnapshotWithDevices(count: number): GpuView {
  return {
    ...gpuSnapshot,
    data: Array.from({ length: count }, (_, index) => ({
      id: `gpu-${index}`,
      host: { watcher: 'local', agent: null },
      model: 'NVIDIA L4',
      vendor: 'NVIDIA',
      index,
      utilizationPercent: 38,
      memoryUsedBytes: 8 * 1024 ** 3,
      memoryTotalBytes: 24 * 1024 ** 3,
      temperatureCelsius: 44,
      temperatureSensor: null,
      powerWatts: 58,
      powerLimitWatts: 72,
      encoderPercent: null,
      decoderPercent: null,
      sampledAt: '2026-12-28T17:00:00.000Z',
      stale: false,
      missing: false,
      memoryAttributed: false,
      limits: { utilizationPercent: null, memoryPercent: null, temperatureCelsius: null },
      peak24h: {
        utilizationPercent: null,
        utilizationAt: null,
        memoryUsedBytes: null,
        memoryUsedAt: null,
        temperatureCelsius: null,
        temperatureAt: null,
        powerWatts: null,
        powerAt: null,
      },
      over: [],
      containers: [],
    })),
  };
}

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mockRouterPush }),
}));

vi.mock('@/services/container', () => ({
  getAllContainers: vi.fn(),
  getContainerRecentStatus: vi.fn(),
  getContainerSummary: vi.fn(),
}));

vi.mock('@/services/stats', () => ({
  getStatsSummary: vi.fn(),
  connectStatsSummaryStream: vi.fn(() => ({
    pause: vi.fn(),
    resume: vi.fn(),
    disconnect: vi.fn(),
    isPaused: vi.fn().mockReturnValue(false),
  })),
}));

vi.mock('@/services/agent', () => ({
  getAgents: vi.fn(),
}));

vi.mock('@/services/server', () => ({
  getServer: vi.fn(),
}));

vi.mock('@/services/watcher', () => ({
  getAllWatchers: vi.fn(),
}));

vi.mock('@/services/registry', () => ({
  getAllRegistries: vi.fn(),
}));

vi.mock('@/services/trigger', () => ({
  getAllTriggers: vi.fn(),
}));

vi.mock('@/services/audit', () => ({
  getAuditLog: vi.fn(),
}));

vi.mock('@/services/container-actions', () => ({
  updateContainer: mockUpdateContainer,
  updateContainers: mockUpdateContainers,
}));

vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({ updateMode: mockUpdateMode }),
}));

vi.mock('@/utils/container-mapper', () => ({
  mapApiContainers: vi.fn((x: any) => x),
  // Only used by the two new defect-1 regression tests below (SSE container
  // add/update patches, which call mapApiContainer singular). No existing
  // test in this file dispatches dd:sse-container-added/updated, so this is
  // inert for the rest of the suite.
  mapApiContainer: vi.fn((x: any) => x),
}));

vi.mock('@/utils/dashboard-container-metrics', async () => {
  const actual = await vi.importActual<typeof import('@/utils/dashboard-container-metrics')>(
    '@/utils/dashboard-container-metrics',
  );
  return {
    ...actual,
    buildDashboardContainerMetrics: (
      ...args: Parameters<typeof actual.buildDashboardContainerMetrics>
    ) => {
      mockBuildDashboardContainerMetrics(...args);
      return actual.buildDashboardContainerMetrics(...args);
    },
  };
});

import { getAgents } from '@/services/agent';
import { getAuditLog } from '@/services/audit';
import {
  getAllContainers,
  getContainerRecentStatus,
  getContainerSummary,
} from '@/services/container';
import { getAllRegistries } from '@/services/registry';
import { getServer } from '@/services/server';
import { connectStatsSummaryStream, getStatsSummary } from '@/services/stats';
import { getAllTriggers } from '@/services/trigger';
import { getAllWatchers } from '@/services/watcher';

const mockGetAllContainers = getAllContainers as ReturnType<typeof vi.fn>;
const mockGetStatsSummary = getStatsSummary as ReturnType<typeof vi.fn>;
const mockConnectStatsSummaryStream = connectStatsSummaryStream as ReturnType<typeof vi.fn>;
const mockGetContainerRecentStatus = getContainerRecentStatus as ReturnType<typeof vi.fn>;
const mockGetContainerSummary = getContainerSummary as ReturnType<typeof vi.fn>;
const mockGetAgents = getAgents as ReturnType<typeof vi.fn>;
const mockGetServer = getServer as ReturnType<typeof vi.fn>;
const mockGetAllWatchers = getAllWatchers as ReturnType<typeof vi.fn>;
const mockGetAllRegistries = getAllRegistries as ReturnType<typeof vi.fn>;
const mockGetAllTriggers = getAllTriggers as ReturnType<typeof vi.fn>;
const mockGetAuditLog = getAuditLog as ReturnType<typeof vi.fn>;
const PREFERENCES_STORAGE_KEY = 'dd-preferences';
const mountedWrappers: VueWrapper[] = [];
const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;

function makeContainer(overrides: Partial<Container> = {}): Container {
  const defaultId = overrides.id ?? 'c1';
  const defaultName = overrides.name ?? 'nginx';
  return {
    id: defaultId,
    identityKey: overrides.identityKey ?? `::local::${defaultName}`,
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
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

interface DashboardDataOverrides {
  watchers?: any[];
  registries?: any[];
  triggers?: any[];
  auditEntries?: any[];
  recentStatuses?: Record<string, string>;
  recentStatusesByIdentity?: Record<string, string>;
  statsSummary?: Partial<import('@/services/stats').ContainerStatsSummarySnapshot>;
}

function mapAuditEntriesToRecentStatuses(auditEntries: any[]): Record<string, string> {
  const statuses: Record<string, string> = {};
  const actionToStatus: Record<string, string> = {
    'update-failed': 'failed',
    'update-applied': 'updated',
    'update-available': 'pending',
  };
  for (const entry of auditEntries) {
    const containerName =
      typeof entry?.containerName === 'string' ? entry.containerName.trim() : '';
    if (!containerName || statuses[containerName]) {
      continue;
    }
    const mappedStatus = actionToStatus[String(entry?.action ?? '')];
    if (mappedStatus) {
      statuses[containerName] = mappedStatus;
    }
  }
  return statuses;
}

async function mountDashboard(
  containers: Container[] = [],
  agents: any[] = [],
  server: any = {},
  overrides: DashboardDataOverrides = {},
) {
  mockGetAllContainers.mockResolvedValue(containers);
  mockGetStatsSummary.mockResolvedValue({
    timestamp: '2026-04-30T00:00:00.000Z',
    watchedCount: 0,
    avgCpuPercent: 0,
    totalMemoryUsageBytes: 0,
    totalMemoryLimitBytes: 0,
    totalMemoryPercent: 0,
    topCpu: [],
    topMemory: [],
    ...(overrides.statsSummary ?? {}),
  });
  mockConnectStatsSummaryStream.mockReturnValue({
    pause: vi.fn(),
    resume: vi.fn(),
    disconnect: vi.fn(),
    isPaused: vi.fn().mockReturnValue(false),
  });
  mockGetContainerSummary.mockResolvedValue({
    containers: {
      total: containers.length,
      running: containers.filter((container) => container.status === 'running').length,
      stopped: containers.filter((container) => container.status !== 'running').length,
    },
    security: { issues: 0 },
  });
  mockGetAgents.mockResolvedValue(agents);
  mockGetServer.mockResolvedValue(server);
  mockGetAllWatchers.mockResolvedValue(overrides.watchers ?? []);
  mockGetAllRegistries.mockResolvedValue(overrides.registries ?? []);
  mockGetAllTriggers.mockResolvedValue(overrides.triggers ?? []);
  mockGetAuditLog.mockResolvedValue({ entries: [] });
  mockGetContainerRecentStatus.mockResolvedValue({
    statuses:
      overrides.recentStatuses ?? mapAuditEntriesToRecentStatuses(overrides.auditEntries ?? []),
    statusesByIdentity: overrides.recentStatusesByIdentity ?? {},
  });

  const { mapApiContainers } = await import('@/utils/container-mapper');
  (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValue(containers);

  const wrapper = mountWithPlugins(DashboardView, {
    global: { components: { DataTable } },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

function mountDashboardView() {
  const wrapper = mountWithPlugins(DashboardView, {
    global: { components: { DataTable } },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('DashboardView', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    mockRouterPush.mockClear();
    mockBuildDashboardContainerMetrics.mockClear();
    mockUpdateMode.value = 'manual';
    gpuView.value = undefined;
    // Default stats mocks (overridden per-test via mountDashboard overrides.statsSummary)
    mockGetStatsSummary.mockResolvedValue({
      timestamp: '2026-04-30T00:00:00.000Z',
      watchedCount: 0,
      avgCpuPercent: 0,
      totalMemoryUsageBytes: 0,
      totalMemoryLimitBytes: 0,
      totalMemoryPercent: 0,
      topCpu: [],
      topMemory: [],
    });
    mockConnectStatsSummaryStream.mockReturnValue({
      pause: vi.fn(),
      resume: vi.fn(),
      disconnect: vi.fn(),
      isPaused: vi.fn().mockReturnValue(false),
    });
    mockUpdateContainer.mockResolvedValue({});
    mockUpdateContainers.mockImplementation(async (containerIds: string[]) => ({
      message: 'Container update requests processed',
      accepted: containerIds.map((containerId) => ({
        containerId,
        containerName: containerId,
        operationId: `op-${containerId}`,
      })),
      rejected: [],
    }));
    const { toasts, dismissToast } = useToast();
    for (const toast of [...toasts.value]) {
      dismissToast(toast.id);
    }
    localStorage.removeItem(PREFERENCES_STORAGE_KEY);
    const { resetPreferences } = await import('@/preferences/store');
    resetPreferences();
    const { useOperationDisplayHold } = await import('@/composables/useOperationDisplayHold');
    useOperationDisplayHold().clearAllOperationDisplayHolds();
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      value: originalRequestAnimationFrame,
      writable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      configurable: true,
      value: originalCancelAnimationFrame,
      writable: true,
    });
    vi.useRealTimers();
  });

  describe('GPU widget placement', () => {
    const readGrid = (wrapper: VueWrapper) => wrapper.getComponent(DashboardGrid).props('layout');
    const rowOf = (wrapper: VueWrapper, id: string) =>
      readGrid(wrapper).find((item) => item.i === id)?.y;
    async function saveLayout() {
      const editToggle = document.querySelector<HTMLButtonElement>(
        '[data-test="dashboard-edit-toggle"]',
      )!;
      editToggle.click();
      await flushPromises();
      editToggle.click();
      await flushPromises();
    }

    const defaultBoards = DASHBOARD_LAYOUT_BREAKPOINTS.flatMap((breakpoint) =>
      [0, 1, 4].map((gpuCount) => ({ breakpoint, gpuCount })),
    );

    it.each(defaultBoards)(
      'fills the $breakpoint default board with $gpuCount GPUs',
      async ({ breakpoint, gpuCount }) => {
        gpuView.value = gpuCount ? gpuSnapshotWithDevices(gpuCount) : undefined;
        const wrapper = await mountDashboard();
        const grid = wrapper.getComponent(DashboardGrid);
        grid.vm.$emit('breakpoint-changed', breakpoint);
        await nextTick();

        const columns = grid.props('columns');
        const visible = readGrid(wrapper).filter(
          (item) => !grid.props('hiddenItems').includes(item.i),
        );
        const height = Math.max(...visible.map(({ y, h }) => y + h));
        const occupancy = Array.from({ length: height * columns }, (_, cell) => {
          const x = cell % columns;
          const y = Math.floor(cell / columns);
          return visible.filter(
            (item) => x >= item.x && x < item.x + item.w && y >= item.y && y < item.y + item.h,
          ).length;
        });
        const last = occupancy.lastIndexOf(1);
        const gaps = occupancy
          .slice(0, last + 1)
          .flatMap((count, cell) => (count === 0 ? [cell] : []));
        // The existing two-column board has a one-cell gap below Images.
        expect(gaps, 'empty cells before the last widget').toEqual(
          !gpuCount && columns === 2 ? [117] : [],
        );
        expect(occupancy.some((count) => count > 1)).toBe(false);
        expect(occupancy.slice(last + 1).every((count) => count === 0)).toBe(true);
      },
    );

    it.each([1, 4])('fits the GPU row to its content with %i GPUs', async (gpuCount) => {
      gpuView.value = gpuSnapshotWithDevices(gpuCount);
      const wrapper = await mountDashboard();
      const grid = wrapper.getComponent(DashboardGrid);

      expect(grid.findAll('[data-test="dashboard-gpu"]')).toHaveLength(gpuCount);
      expect((grid.element as HTMLElement).style.gridTemplateRows).toMatch(/\bauto\b/);
      const gpu = grid.get<HTMLElement>('[data-widget-id="gpu"]');
      expect(gpu.element.style.gridRow).toMatch(/\/ span 1$/);
    });

    const oldDefault: PersistedLayoutItem[] = [
      { i: 'stat-approvals', x: 0, y: 0, w: 3, h: 3 },
      { i: 'stat-updates', x: 3, y: 0, w: 3, h: 3 },
      { i: 'stat-containers', x: 6, y: 0, w: 3, h: 3 },
      { i: 'stat-security', x: 9, y: 0, w: 3, h: 3 },
      { i: 'recent-updates', x: 0, y: 3, w: 8, h: 10 },
      { i: 'security-overview', x: 8, y: 3, w: 4, h: 10 },
      { i: 'gpu', x: 0, y: 13, w: 8, h: 12 },
      { i: 'host-status', x: 8, y: 13, w: 4, h: 9 },
      { i: 'stat-images', x: 8, y: 22, w: 4, h: 3 },
      { i: 'resource-usage', x: 0, y: 25, w: 4, h: 12 },
      { i: 'update-breakdown', x: 4, y: 25, w: 4, h: 8 },
      { i: 'stat-registries', x: 4, y: 33, w: 4, h: 4 },
      { i: 'operations-history', x: 0, y: 37, w: 12, h: 8 },
    ];

    it('preserves a stored previous default', async () => {
      const { preferences } = await import('@/preferences/store');
      preferences.dashboard.gridLayouts.lg = structuredClone(oldDefault);
      gpuView.value = gpuSnapshotWithDevices(1);
      const wrapper = await mountDashboard();

      expect(readGrid(wrapper)).toEqual(
        expect.arrayContaining(oldDefault.map((item) => expect.objectContaining(item))),
      );
      expect(
        (wrapper.getComponent(DashboardGrid).element as HTMLElement).style.gridTemplateRows,
      ).toBe('');
      expect(preferences.dashboard.gridLayouts.lg).toEqual(oldDefault);
    });

    it('makes room under the updates list in a board stored before the GPU widget existed', async () => {
      const { preferences } = await import('@/preferences/store');
      const saved = oldDefault
        .filter(({ i }) => i !== 'gpu')
        .map((item) => (item.y >= 25 ? { ...item, y: item.y - 12 } : item));
      preferences.dashboard.gridLayouts.lg = structuredClone(saved);
      gpuView.value = gpuSnapshotWithDevices(1);
      const wrapper = await mountDashboard();

      expect(readGrid(wrapper)).toEqual(
        expect.arrayContaining(oldDefault.map((item) => expect.objectContaining(item))),
      );
      expect(
        (wrapper.getComponent(DashboardGrid).element as HTMLElement).style.gridTemplateRows,
      ).toBe('');
      expect(preferences.dashboard.gridLayouts.lg).toEqual(saved);
    });

    it('does not move the GPU widget when the user opens and saves a layout without edits', async () => {
      gpuView.value = gpuSnapshot;
      const wrapper = await mountDashboard();
      const gpuRow = rowOf(wrapper, 'gpu');
      expect(gpuRow).toBe(13);

      await saveLayout();

      expect(rowOf(wrapper, 'gpu')).toBe(gpuRow);
      const { preferences } = await import('@/preferences/store');
      expect(preferences.dashboard.gridLayouts.lg?.find((item) => item.i === 'gpu')?.y).toBe(
        gpuRow,
      );
    });

    it('keeps the default GPU row through compaction and reset', async () => {
      gpuView.value = gpuSnapshotWithDevices(1);
      const wrapper = await mountDashboard();
      const gpuRow = rowOf(wrapper, 'gpu');

      document.querySelector<HTMLButtonElement>('[data-test="dashboard-edit-toggle"]')!.click();
      await nextTick();
      const compact = wrapper
        .findAll('aside button')
        .find((button) => button.text() === i18n.global.t('dashboardView.widgetPanel.compact'));
      await compact!.trigger('click');

      expect(rowOf(wrapper, 'gpu')).toBe(gpuRow);
      await wrapper.get('[data-preset="default"]').trigger('click');
      expect(rowOf(wrapper, 'gpu')).toBe(gpuRow);
    });

    it('preserves an in-progress edit when the GPU exporter becomes available', async () => {
      const wrapper = await mountDashboard();
      document.querySelector<HTMLButtonElement>('[data-test="dashboard-edit-toggle"]')!.click();
      await nextTick();
      const grid = wrapper.getComponent(DashboardGrid);
      const edited = readGrid(wrapper).map((item) =>
        item.i === 'operations-history' ? { ...item, y: 60 } : item,
      );
      grid.vm.$emit('update:layout', edited);
      await nextTick();

      gpuView.value = gpuSnapshotWithDevices(1);
      await nextTick();
      expect(readGrid(wrapper)).toEqual(edited);
    });

    it('closes the unavailable GPU row on phones without changing its saved position', async () => {
      gpuView.value = gpuSnapshot;
      const wrapper = await mountDashboard();
      wrapper.getComponent(DashboardGrid).vm.$emit('breakpoint-changed', 'xxs');
      await flushPromises();
      await saveLayout();
      const { preferences } = await import('@/preferences/store');
      const gpuItem = preferences.dashboard.gridLayouts.xxs?.find((item) => item.i === 'gpu');
      expect(gpuItem).toBeDefined();
      const securityRow = rowOf(wrapper, 'security-overview')!;

      gpuView.value = { ...gpuSnapshot, sources: [] };
      await nextTick();
      expect(wrapper.getComponent(DashboardGrid).props('hiddenItems')).toContain('gpu');
      expect(rowOf(wrapper, 'security-overview')).toBe(securityRow - gpuItem!.h);
      expect(preferences.dashboard.gridLayouts.xxs?.find((item) => item.i === 'gpu')).toEqual(
        gpuItem,
      );

      gpuView.value = gpuSnapshot;
      await nextTick();
      expect(rowOf(wrapper, 'security-overview')).toBe(securityRow);
    });
  });

  describe('layout spacing', () => {
    it('updates the open widget picker to the existing French titles without resetting visibility', async () => {
      const originalLocale = i18n.global.locale.value;
      try {
        i18n.global.locale.value = 'en';
        const wrapper = await mountDashboard();
        const editToggle = document.querySelector('[data-test="dashboard-edit-toggle"]');
        if (!(editToggle instanceof HTMLButtonElement)) throw new Error('Missing edit toggle');
        editToggle.click();
        await flushPromises();
        const checkboxes = wrapper.findAll('aside input[type="checkbox"]');
        expect(checkboxes).toHaveLength(15);
        await checkboxes[0].setValue(false);
        expect((checkboxes[0].element as HTMLInputElement).checked).toBe(false);
        const requests = mockGetAllContainers.mock.calls.length;

        i18n.global.locale.value = 'fr';
        await nextTick();
        expect(wrapper.findAll('aside label > span.flex-1').map((label) => label.text())).toEqual([
          'Conteneurs',
          'Mises à jour disponibles',
          'Problèmes de sécurité',
          'Registries',
          'Approbations',
          'Mises à jour disponibles',
          'Vue sécurité',
          'Utilisation des ressources',
          'État des hôtes',
          'Répartition des mises à jour',
          'Images',
          'Triggers',
          'Watchers',
          'Activité récente',
          'Historique des mises à jour',
        ]);
        expect(
          (wrapper.find('aside input[type="checkbox"]').element as HTMLInputElement).checked,
        ).toBe(false);
        expect(mockGetAllContainers).toHaveBeenCalledTimes(requests);
        expect(mockUpdateContainer).not.toHaveBeenCalled();
        expect(mockUpdateContainers).not.toHaveBeenCalled();
      } finally {
        i18n.global.locale.value = originalLocale;
      }
    });

    it('extends scroll container edge-to-edge via negative margins on root', () => {
      mockGetAllContainers.mockReturnValue(new Promise(() => {}));
      mockGetAgents.mockReturnValue(new Promise(() => {}));
      mockGetServer.mockReturnValue(new Promise(() => {}));

      const wrapper = mountDashboardView();
      const root = wrapper.find('.flex.flex-col.flex-1.min-h-0');
      expect(root.exists()).toBe(true);
      expect(root.classes()).toContain('-ml-4');
      expect(root.classes()).toContain('-mr-2');
      expect(root.classes()).toContain('-my-4');
    });

    it('applies internal padding on the scroll container for visual spacing', () => {
      mockGetAllContainers.mockReturnValue(new Promise(() => {}));
      mockGetAgents.mockReturnValue(new Promise(() => {}));
      mockGetServer.mockReturnValue(new Promise(() => {}));

      const wrapper = mountDashboardView();
      const scrollArea = wrapper.find('.overflow-y-auto');
      expect(scrollArea.exists()).toBe(true);
      expect(scrollArea.classes()).toContain('px-2');
      expect(scrollArea.classes()).toContain('py-1');
      expect(scrollArea.classes()).toContain('sm:pr-6');
    });

    it('uses the zero-dependency custom dashboard grid', async () => {
      await mountDashboard([makeContainer({ newTag: '2.0.0' })]);
      expect(dashboardViewSource).toContain('<DashboardGrid');
      expect(dashboardViewSource).not.toContain('grid-layout-plus');
    });

    it('shows customization size badges from the actual widget resize bounds', async () => {
      const wrapper = await mountDashboard();
      const editToggle = document.querySelector('[data-test="dashboard-edit-toggle"]');
      if (!(editToggle instanceof HTMLButtonElement)) throw new Error('Missing edit toggle');
      editToggle.click();
      await flushPromises();
      const labels = wrapper
        .findAll('label')
        .filter((label) => label.find('input[type="checkbox"]').exists());
      expect(
        labels.map((label) => label.findAll('.text-4xs').map((badge) => badge.text())),
      ).toEqual([
        ['S'],
        ['S'],
        ['S'],
        ['S'],
        ['S'],
        ['M', 'L'],
        ['S', 'M'],
        ['M', 'L'],
        ['S', 'M', 'L'],
        ['S', 'M', 'L'],
        ['S'],
        ['S'],
        ['S'],
        ['M', 'L'],
        ['M', 'L'],
      ]);
    });

    it('keeps editable widgets vertically pannable while customizing', async () => {
      const wrapper = await mountDashboard([makeContainer({ newTag: '2.0.0' })]);

      const editToggle = document.querySelector('[data-test="dashboard-edit-toggle"]');
      expect(editToggle).not.toBeNull();
      (editToggle as HTMLButtonElement).click();
      await flushPromises();

      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      expect(widget.attributes('style')).toContain('touch-action: pan-y');
    });

    it('applies shared scroll containment utilities to the customize panel viewport', async () => {
      const wrapper = await mountDashboard([makeContainer({ newTag: '2.0.0' })]);

      const editToggle = document.querySelector('[data-test="dashboard-edit-toggle"]');
      expect(editToggle).not.toBeNull();
      (editToggle as HTMLButtonElement).click();
      await flushPromises();

      const scrollViewport = wrapper.find('aside .overflow-y-auto');
      expect(scrollViewport.exists()).toBe(true);
      expect(scrollViewport.classes()).toContain('overscroll-contain');
      expect(scrollViewport.classes()).toContain('dd-scroll-stable');
      expect(scrollViewport.classes()).toContain('dd-touch-scroll');
    });

    it('caches widget breakpoint bounds instead of calling getWidgetBoundsForBreakpoint in each GridItem size prop', () => {
      expect(dashboardViewSource).not.toContain(
        ':min-w="getWidgetBoundsForBreakpoint(item.i as DashboardWidgetId, currentBreakpoint).minW"',
      );
      expect(dashboardViewSource).not.toContain(
        ':min-h="getWidgetBoundsForBreakpoint(item.i as DashboardWidgetId, currentBreakpoint).minH"',
      );
      expect(dashboardViewSource).not.toContain(
        ':max-w="getWidgetBoundsForBreakpoint(item.i as DashboardWidgetId, currentBreakpoint).maxW"',
      );
      expect(dashboardViewSource).not.toContain(
        ':max-h="getWidgetBoundsForBreakpoint(item.i as DashboardWidgetId, currentBreakpoint).maxH"',
      );
    });

    it('computes a positive auto-scroll delta near the dashboard bottom edge', () => {
      const delta = computeDashboardDragScrollDelta(395, { top: 0, bottom: 400 } as DOMRect);

      expect(delta).toBeGreaterThan(0);
      expect(clampDashboardScroll(100 + delta, 0, 800)).toBeGreaterThan(100);
    });

    it('computes a negative auto-scroll delta near the dashboard top edge', () => {
      const delta = computeDashboardDragScrollDelta(5, { top: 0, bottom: 400 } as DOMRect);

      expect(delta).toBeLessThan(0);
      expect(clampDashboardScroll(180 + delta, 0, 800)).toBeLessThan(180);
    });

    it('does not auto-scroll when the pointer stays away from the dashboard edges', () => {
      expect(computeDashboardDragScrollDelta(200, { top: 0, bottom: 400 } as DOMRect)).toBe(0);
    });

    it('does not queue another drag auto-scroll frame after drag cleanup occurs mid-frame', async () => {
      const frameCallbacks: FrameRequestCallback[] = [];
      const requestAnimationFrameMock = vi.fn((callback: FrameRequestCallback) => {
        frameCallbacks.push(callback);
        return frameCallbacks.length;
      });
      const cancelAnimationFrameMock = vi.fn();
      Object.defineProperty(globalThis, 'requestAnimationFrame', {
        configurable: true,
        value: requestAnimationFrameMock,
        writable: true,
      });
      Object.defineProperty(globalThis, 'cancelAnimationFrame', {
        configurable: true,
        value: cancelAnimationFrameMock,
        writable: true,
      });

      const wrapper = await mountDashboard([makeContainer({ newTag: '2.0.0' })]);
      const editToggle = document.querySelector('[data-test="dashboard-edit-toggle"]');
      expect(editToggle).not.toBeNull();
      (editToggle as HTMLButtonElement).click();
      await flushPromises();

      const scrollArea = wrapper.find('.overflow-y-auto').element as HTMLElement;
      let pointerEnded = false;
      const getBoundingClientRectSpy = vi
        .spyOn(scrollArea, 'getBoundingClientRect')
        .mockImplementation(() => {
          if (!pointerEnded) {
            pointerEnded = true;
            const pointerUpEvent = new Event('pointerup', { bubbles: true, cancelable: true });
            Object.defineProperties(pointerUpEvent, {
              pointerId: { value: 1 },
              clientY: { value: 395 },
            });
            window.dispatchEvent(pointerUpEvent);
          }
          return { top: 0, bottom: 400 } as DOMRect;
        });

      try {
        const dragHandle = wrapper.find('.drag-handle');
        expect(dragHandle.exists()).toBe(true);
        const frameCountBeforeDrag = frameCallbacks.length;

        const pointerDownEvent = new Event('pointerdown', { bubbles: true, cancelable: true });
        Object.defineProperties(pointerDownEvent, {
          pointerId: { value: 1 },
          clientY: { value: 390 },
        });
        dragHandle.element.dispatchEvent(pointerDownEvent);

        const pointerMoveEvent = new Event('pointermove', { bubbles: true, cancelable: true });
        Object.defineProperties(pointerMoveEvent, {
          pointerId: { value: 1 },
          clientY: { value: 395 },
        });
        window.dispatchEvent(pointerMoveEvent);

        expect(frameCallbacks.length).toBe(frameCountBeforeDrag + 1);
        frameCallbacks[frameCountBeforeDrag](0);
        await flushPromises();

        expect(frameCallbacks.length).toBe(frameCountBeforeDrag + 1);
      } finally {
        getBoundingClientRectSpy.mockRestore();
      }
    });
  });

  describe('loading state', () => {
    it('shows loading text before data resolves', () => {
      mockGetAllContainers.mockReturnValue(new Promise(() => {}));
      mockGetAgents.mockReturnValue(new Promise(() => {}));
      mockGetServer.mockReturnValue(new Promise(() => {}));

      const wrapper = mountDashboardView();
      expect(wrapper.text()).toContain('Loading dashboard...');
    });

    it('hides loading text after data resolves', async () => {
      const wrapper = await mountDashboard();
      expect(wrapper.text()).not.toContain('Loading dashboard...');
    });
  });

  describe('maintenance countdown timer', () => {
    const maintenanceWindowWatcher = {
      id: 'w1',
      configuration: {
        maintenanceWindow: 'Sun 02:00-03:00 UTC',
      },
    };
    let originalVisibilityState: PropertyDescriptor | undefined;

    const setVisibilityState = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    beforeEach(() => {
      originalVisibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      setVisibilityState('visible');
    });

    afterEach(() => {
      if (originalVisibilityState) {
        Object.defineProperty(document, 'visibilityState', originalVisibilityState);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
    });

    it('does not start timer when no maintenance windows exist', async () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(window, 'setInterval');

      try {
        await mountDashboard([makeContainer()], [], {}, { watchers: [] });
        expect(setIntervalSpy).not.toHaveBeenCalled();
      } finally {
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('starts timer when at least one maintenance window exists', async () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(window, 'setInterval');

      try {
        await mountDashboard([makeContainer()], [], {}, { watchers: [maintenanceWindowWatcher] });
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
      } finally {
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('pauses while hidden and resumes when visible again', async () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

      try {
        await mountDashboard([makeContainer()], [], {}, { watchers: [maintenanceWindowWatcher] });
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        const timerId = setIntervalSpy.mock.results[0]?.value;

        setVisibilityState('hidden');
        expect(clearIntervalSpy).toHaveBeenCalledWith(timerId);

        setVisibilityState('visible');
        expect(setIntervalSpy).toHaveBeenCalledTimes(2);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('stops timer when maintenance windows are removed after refresh', async () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

      try {
        await mountDashboard([makeContainer()], [], {}, { watchers: [maintenanceWindowWatcher] });
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        const timerId = setIntervalSpy.mock.results[0]?.value;

        mockGetAllWatchers.mockResolvedValueOnce([]);
        // dd:sse-resync-required forces a full refetch including static endpoints (no TTL skip),
        // so watchers are re-fetched and the now-empty list stops the maintenance window timer.
        globalThis.dispatchEvent(
          new CustomEvent('dd:sse-resync-required', { detail: { reason: 'boot-mismatch' } }),
        );
        vi.advanceTimersByTime(1_000);
        await flushPromises();

        expect(clearIntervalSpy).toHaveBeenCalledWith(timerId);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('clears the timer on unmount', async () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

      try {
        const wrapper = await mountDashboard(
          [makeContainer()],
          [],
          {},
          { watchers: [maintenanceWindowWatcher] },
        );
        const timerId = setIntervalSpy.mock.results[0]?.value;

        mountedWrappers.splice(mountedWrappers.indexOf(wrapper), 1);
        wrapper.unmount();

        expect(clearIntervalSpy).toHaveBeenCalledWith(timerId);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe('SSE refresh behavior', () => {
    it('performs full data refresh on dd:sse-connected and dd:sse-resync-required (#229)', async () => {
      vi.useFakeTimers();
      try {
        await mountDashboard([makeContainer()]);
        const containersCallsBefore = mockGetAllContainers.mock.calls.length;

        // dd:sse-connected schedules a debounced full refresh (replaces old container-changed path)
        globalThis.dispatchEvent(new CustomEvent('dd:sse-connected'));
        vi.advanceTimersByTime(1000);
        await flushPromises();

        expect(mockGetAllContainers.mock.calls.length).toBeGreaterThan(containersCallsBefore);
      } finally {
        vi.useRealTimers();
      }
    });

    it('debounces burst SSE events into a single full refresh', async () => {
      // dd:sse-connected goes through the full-live mode: live endpoints always refetch,
      // but static endpoints (server/agents/watchers/registries) are TTL-guarded and skipped
      // when a successful fetch happened within 30 s. This test confirms the burst is still
      // collapsed into a single scheduled refresh and only live endpoints are called.
      vi.useFakeTimers();
      try {
        await mountDashboard([makeContainer()]);
        const summaryCallsBefore = mockGetContainerSummary.mock.calls.length;
        const containersCallsBefore = mockGetAllContainers.mock.calls.length;
        const serverCallsBefore = mockGetServer.mock.calls.length;
        const agentsCallsBefore = mockGetAgents.mock.calls.length;
        const watchersCallsBefore = mockGetAllWatchers.mock.calls.length;
        const registriesCallsBefore = mockGetAllRegistries.mock.calls.length;
        const recentStatusCallsBefore = mockGetContainerRecentStatus.mock.calls.length;

        globalThis.dispatchEvent(new CustomEvent('dd:sse-container-changed'));
        globalThis.dispatchEvent(new CustomEvent('dd:sse-scan-completed'));
        globalThis.dispatchEvent(new CustomEvent('dd:sse-connected'));
        await flushPromises();

        // Nothing fires before the debounce window expires
        expect(mockGetAllContainers).toHaveBeenCalledTimes(containersCallsBefore);
        expect(mockGetServer).toHaveBeenCalledTimes(serverCallsBefore);
        expect(mockGetAgents).toHaveBeenCalledTimes(agentsCallsBefore);
        expect(mockGetAllWatchers).toHaveBeenCalledTimes(watchersCallsBefore);
        expect(mockGetAllRegistries).toHaveBeenCalledTimes(registriesCallsBefore);
        expect(mockGetContainerRecentStatus).toHaveBeenCalledTimes(recentStatusCallsBefore);
        expect(mockGetContainerSummary).toHaveBeenCalledTimes(summaryCallsBefore);

        vi.advanceTimersByTime(1000);
        await flushPromises();

        // Live endpoints always refetch on dd:sse-connected (full-live mode)
        expect(mockGetAllContainers).toHaveBeenCalledTimes(containersCallsBefore + 1);
        expect(mockGetContainerRecentStatus).toHaveBeenCalledTimes(recentStatusCallsBefore + 1);
        // Static endpoints are TTL-guarded and skipped (fetched during mount within 30 s)
        expect(mockGetServer).toHaveBeenCalledTimes(serverCallsBefore);
        expect(mockGetAgents).toHaveBeenCalledTimes(agentsCallsBefore);
        expect(mockGetAllWatchers).toHaveBeenCalledTimes(watchersCallsBefore);
        expect(mockGetAllRegistries).toHaveBeenCalledTimes(registriesCallsBefore);
        expect(mockGetContainerSummary).toHaveBeenCalledTimes(summaryCallsBefore);
      } finally {
        vi.useRealTimers();
      }
    });

    it('dd:sse-resync-required refetches all endpoints including static ones (no TTL skip)', async () => {
      vi.useFakeTimers();
      try {
        await mountDashboard([makeContainer()]);
        const containersCallsBefore = mockGetAllContainers.mock.calls.length;
        const serverCallsBefore = mockGetServer.mock.calls.length;
        const watchersCallsBefore = mockGetAllWatchers.mock.calls.length;

        globalThis.dispatchEvent(
          new CustomEvent('dd:sse-resync-required', { detail: { reason: 'boot-mismatch' } }),
        );
        vi.advanceTimersByTime(1000);
        await flushPromises();

        expect(mockGetAllContainers).toHaveBeenCalledTimes(containersCallsBefore + 1);
        expect(mockGetServer).toHaveBeenCalledTimes(serverCallsBefore + 1);
        expect(mockGetAllWatchers).toHaveBeenCalledTimes(watchersCallsBefore + 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not show loading state during SSE refresh after initial load', async () => {
      vi.useFakeTimers();
      try {
        const wrapper = await mountDashboard([makeContainer()]);
        mockGetContainerSummary.mockReturnValueOnce(new Promise(() => {}));

        globalThis.dispatchEvent(new CustomEvent('dd:sse-container-changed'));
        vi.advanceTimersByTime(1000);
        await flushPromises();

        expect(wrapper.text()).not.toContain('Loading dashboard...');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('error state', () => {
    it('shows error message on fetch failure', async () => {
      mockGetAllContainers.mockRejectedValue(new Error('Network error'));
      mockGetAgents.mockResolvedValue([]);
      mockGetServer.mockResolvedValue({});

      const wrapper = mountDashboardView();
      await flushPromises();

      expect(wrapper.text()).toContain('Failed to load dashboard');
      expect(wrapper.text()).toContain('Network error');
    });
  });

  describe('stat cards', () => {
    it('computes stats and security aggregates from one container metrics pass', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'nginx-1', image: 'nginx', bouncer: 'blocked' }),
        makeContainer({
          id: 'c2',
          name: 'nginx-2',
          image: 'nginx',
          updateKind: 'minor',
          bouncer: 'unsafe',
        }),
        makeContainer({
          id: 'c3',
          name: 'redis',
          image: 'redis',
          status: 'stopped',
          bouncer: 'safe',
        }),
      ];

      await mountDashboard(containers);

      expect(mockBuildDashboardContainerMetrics).toHaveBeenCalledTimes(1);
    });

    it('computes total containers count', async () => {
      const containers = [makeContainer(), makeContainer({ id: 'c2', name: 'redis' })];
      const wrapper = await mountDashboard(containers);
      // Stat cards include "Containers" label and the count
      expect(wrapper.text()).toContain('Containers');
      expect(wrapper.text()).toContain('2');
    });

    it('shows running and stopped container breakdown', async () => {
      const containers = [
        makeContainer({ status: 'running' }),
        makeContainer({ id: 'c2', name: 'redis', status: 'running' }),
        makeContainer({ id: 'c3', name: 'postgres', status: 'stopped' }),
      ];
      const wrapper = await mountDashboard(containers);
      const statCards = wrapper.findAll('.stat-card');
      const containersCard = statCards.find((c) => c.text().includes('Containers'));

      expect(containersCard?.text()).toContain('2 running');
      expect(containersCard?.text()).toContain('1 stopped');
      expect(containersCard?.attributes('aria-label')).toContain('1 stopped');
    });

    it('computes updates available count', async () => {
      const containers = [
        makeContainer({ updateKind: 'major', newTag: '2.0.0' }),
        makeContainer({ id: 'c2', name: 'redis' }),
      ];
      const wrapper = await mountDashboard(containers);
      expect(wrapper.text()).toContain('Updates available');
      // One container with updateKind
      const statCards = wrapper.findAll('.stat-card');
      const updatesCard = statCards.find((c) => c.text().includes('Updates available'));
      expect(updatesCard?.text()).toContain('1');
    });

    it('hides pinned containers across dashboard widgets when hidePinned is enabled, including ones with updates (#305)', async () => {
      // Hide Pinned is a pure declutter: pinned containers are hidden from
      // dashboard widgets regardless of update status. Users who want to see
      // a pinned row with a pending update uncheck the filter.
      const { flushPreferences, preferences } = await import('@/preferences/store');
      preferences.containers.filters.hidePinned = true;
      flushPreferences();

      const wrapper = await mountDashboard([
        makeContainer({
          id: 'floating',
          name: 'floating',
          updateKind: 'major',
          newTag: '2.0.0',
          tagPrecision: 'floating',
          tagPinned: false,
        }),
        makeContainer({
          id: 'pinned',
          name: 'pinned',
          updateKind: 'minor',
          newTag: '1.2.4',
          currentTag: '16-alpine',
          tagPrecision: 'floating',
          tagPinned: true,
        }),
      ]);

      const statCards = wrapper.findAll('.stat-card');
      const updatesCard = statCards.find((c) => c.text().includes('Updates available'));
      expect(updatesCard?.text()).toContain('1');

      const recentUpdatesWidget = wrapper.find('[data-widget-id="recent-updates"]');
      expect(recentUpdatesWidget.text()).toContain('floating');
      expect(recentUpdatesWidget.text()).not.toContain('pinned');

      const updateBreakdownWidget = wrapper.find('[data-widget-id="update-breakdown"]');
      expect(updateBreakdownWidget.text()).toContain('Major');
    });

    it('computes security issues count from blocked and unsafe', async () => {
      const containers = [
        makeContainer({ bouncer: 'blocked' }),
        makeContainer({ id: 'c2', name: 'redis', image: 'redis', bouncer: 'unsafe' }),
        makeContainer({ id: 'c3', name: 'postgres', image: 'postgres', bouncer: 'safe' }),
      ];
      const wrapper = await mountDashboard(containers);
      const statCards = wrapper.findAll('.stat-card');
      const securityCard = statCards.find((c) => c.text().includes('Security issues'));
      expect(securityCard?.text()).toContain('2');
    });

    it('counts security issues by image, not by container', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'api-1', image: 'nginx', bouncer: 'blocked' }),
        makeContainer({ id: 'c2', name: 'api-2', image: 'nginx', bouncer: 'unsafe' }),
      ];
      const wrapper = await mountDashboard(containers);
      const statCards = wrapper.findAll('.stat-card');
      const securityCard = statCards.find((c) => c.text().includes('Security issues'));
      expect(securityCard?.text()).toContain('1');
    });

    it('computes registry count from dashboard inputs', async () => {
      const wrapper = await mountDashboard(
        [],
        [],
        {},
        {
          registries: [{ id: 'r1' }],
        },
      );

      const statCards = wrapper.findAll('.stat-card');
      const registriesCard = statCards.find((c) => c.text().includes('Registries'));

      expect(registriesCard?.text()).toContain('1');
    });
  });

  describe('recent updates list', () => {
    it('shows containers with newTag in the container log table', async () => {
      const containers = [
        makeContainer({ newTag: '2.0.0' }),
        makeContainer({ id: 'c2', name: 'redis', newTag: '7.0.0', currentTag: '6.0.0' }),
      ];
      const wrapper = await mountDashboard(containers);
      expect(wrapper.text()).toContain('nginx');
      expect(wrapper.text()).toContain('redis');
      expect(wrapper.text()).toContain('2.0.0');
      expect(wrapper.text()).toContain('7.0.0');
    });

    it('shows all pending updates without a hard cap', async () => {
      const containers = Array.from({ length: 12 }, (_, i) =>
        makeContainer({
          id: `c${i}`,
          name: `container-${i}`,
          newTag: `${i + 1}.0.0`,
        }),
      );
      const wrapper = await mountDashboard(containers);
      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      const rows = widget.findAll('[data-test="dashboard-update-row"]');
      expect(rows.length).toBe(12);
    });

    it('keeps update actions in each scrollable list row', async () => {
      const wrapper = await mountDashboard([makeContainer({ newTag: '2.0.0' })]);
      const widget = wrapper.get('[data-widget-id="recent-updates"]');
      const row = widget.get('[data-test="dashboard-update-row"]');
      expect(widget.get('.dd-scroll-stable').classes()).toContain('overflow-y-auto');
      expect(row.find('[data-test="dashboard-update-btn"]').exists()).toBe(true);
    });

    it('orders recent updates by newest detected update first', async () => {
      const containers = [
        {
          ...makeContainer({ id: 'c1', name: 'alpha', newTag: '2.0.0' }),
          updateDetectedAt: '2026-02-27T10:00:00.000Z',
        } as Container,
        {
          ...makeContainer({ id: 'c2', name: 'beta', newTag: '2.0.0' }),
          updateDetectedAt: '2026-02-28T10:00:00.000Z',
        } as Container,
        {
          ...makeContainer({ id: 'c3', name: 'gamma', newTag: '2.0.0' }),
          updateDetectedAt: '2026-02-26T10:00:00.000Z',
        } as Container,
      ];

      const wrapper = await mountDashboard(containers);
      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      const rows = widget.findAll('[data-test="dashboard-update-row"]');
      const names = rows.map((row) => row.get('[data-test="dashboard-update-name"]').text());

      expect(names).toEqual(['beta', 'alpha', 'gamma']);
    });

    it('does not show containers without newTag in the recent updates table', async () => {
      const containers = [
        makeContainer({ name: 'no-update' }),
        makeContainer({ id: 'c2', name: 'has-update', newTag: '2.0.0' }),
      ];
      const wrapper = await mountDashboard(containers);
      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      const rows = widget.findAll('[data-test="dashboard-update-row"]');
      expect(rows.length).toBe(1);
      expect(rows[0].text()).toContain('has-update');
    });

    it('shows snoozed, skipped, and maturity-blocked policy updates in recent updates', async () => {
      const containers = [
        {
          ...makeContainer({
            id: 'c1',
            name: 'snoozed-nginx',
            currentTag: '1.0.0',
            newTag: null,
          }),
          updatePolicyState: 'snoozed',
          suppressedUpdateTag: '1.1.0',
        } as Container,
        {
          ...makeContainer({
            id: 'c2',
            name: 'skipped-redis',
            currentTag: '6.0.0',
            newTag: null,
          }),
          updatePolicyState: 'skipped',
          suppressedUpdateTag: '7.0.0',
        } as Container,
        {
          ...makeContainer({
            id: 'c3',
            name: 'maturity-blocked-postgres',
            currentTag: '15.0.0',
            newTag: null,
          }),
          updatePolicyState: 'maturity-blocked',
          suppressedUpdateTag: '16.0.0',
        } as Container,
      ];

      const wrapper = await mountDashboard(containers);
      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      const rows = widget.findAll('[data-test="dashboard-update-row"]');
      expect(rows.length).toBe(3);
      const rowTexts = rows.map((row) => row.text().toLowerCase());
      expect(
        rowTexts.some((text) => text.includes('snoozed-nginx') && text.includes('snoozed')),
      ).toBe(true);
      expect(
        rowTexts.some((text) => text.includes('skipped-redis') && text.includes('skipped')),
      ).toBe(true);
      expect(
        rowTexts.some(
          (text) =>
            text.includes('maturity-blocked-postgres') && text.includes('maturity policy waiting'),
        ),
      ).toBe(true);
    });

    it('uses the latest audit outcome to render each row status', async () => {
      const containers = [
        makeContainer({ id: 'c1', name: 'redis', currentTag: '6.0.0', newTag: '7.0.0' }),
      ];
      const wrapper = await mountDashboard(
        containers,
        [],
        {},
        {
          auditEntries: [
            {
              id: 'a1',
              timestamp: '2026-02-28T10:00:00.000Z',
              action: 'update-failed',
              containerName: 'redis',
              status: 'error',
            },
          ],
        },
      );

      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      const rows = widget.findAll('[data-test="dashboard-update-row"]');
      expect(rows.length).toBe(1);
      expect(rows[0].text()).toContain('redis');
    });

    it('does not include registry check failures in recent updates', async () => {
      const containers = [
        makeContainer({
          id: 'c1',
          name: 'registry-fail',
          newTag: null,
          updateKind: null,
          registryError: 'Registry request failed: unauthorized',
        }),
        makeContainer({
          id: 'c2',
          name: 'has-update',
          newTag: '2.0.0',
          updateKind: 'major',
        }),
      ];
      const wrapper = await mountDashboard(containers);
      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      const rows = widget.findAll('[data-test="dashboard-update-row"]');
      const errorRow = rows.find((r) => r.text().includes('registry-fail'));
      const pendingRow = rows.find((r) => r.text().includes('has-update'));

      expect(errorRow).toBeUndefined();
      expect(pendingRow).toBeDefined();
    });

    it('renders release notes links when available in recent updates rows', async () => {
      const containers = [
        makeContainer({
          id: 'c1',
          name: 'api',
          newTag: '2.0.0',
          releaseLink: 'https://example.com/releases/api-2.0.0',
        }),
      ];

      const wrapper = await mountDashboard(containers);
      const widget = wrapper.get('[data-widget-id="recent-updates"]');
      expect(widget.find('[data-test="release-link"]').exists()).toBe(false);
      await widget.get('[data-test="dashboard-row-menu"]').trigger('click');
      const releaseBtn = widget.find('[data-test="release-link"]');

      expect(releaseBtn.exists()).toBe(true);
    });

    it('shows an empty state when no recent updates are available', async () => {
      const wrapper = await mountDashboard([makeContainer()]);
      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      expect(widget.text()).toContain('No updates available');
    });

    it('shows the same empty state when there are zero containers', async () => {
      const wrapper = await mountDashboard([]);
      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      expect(widget.text()).toContain('No updates available');
    });
  });

  describe('security summary', () => {
    it('shows total image count above the bars', async () => {
      const containers = [
        makeContainer({ bouncer: 'safe', image: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis', image: 'redis', bouncer: 'unsafe' }),
        makeContainer({ id: 'c3', name: 'postgres', image: 'postgres', bouncer: 'blocked' }),
      ];
      const wrapper = await mountDashboard(containers);
      expect(wrapper.get('[data-widget-id="security-overview"]').text()).toContain('3 images');
    });

    it('shows clean and issue counts in the coverage rows', async () => {
      const containers = [
        makeContainer({ bouncer: 'safe', image: 'nginx' }),
        makeContainer({ id: 'c2', name: 'redis', image: 'redis', bouncer: 'safe' }),
        makeContainer({ id: 'c3', name: 'postgres', image: 'postgres', bouncer: 'blocked' }),
      ];
      const wrapper = await mountDashboard(containers);
      const headline = wrapper.get('[data-test="security-headline"]').text();
      expect(headline).toContain('1 of 3');
      expect(headline).toContain('2 Clean');
    });

    it('shows a severity breakdown when scan summaries are available', async () => {
      const containers = [
        {
          ...makeContainer({ id: 'c1', name: 'api', bouncer: 'blocked' }),
          securityScanState: 'scanned',
          securitySummary: { critical: 1, high: 2, medium: 0, low: 1, unknown: 0 },
        },
        {
          ...makeContainer({ id: 'c2', name: 'web', bouncer: 'safe' }),
          securityScanState: 'scanned',
          securitySummary: { critical: 0, high: 0, medium: 3, low: 0, unknown: 0 },
        },
      ] as Array<
        Container & {
          securitySummary?: {
            critical: number;
            high: number;
            medium: number;
            low: number;
            unknown: number;
          };
        }
      >;

      const wrapper = await mountDashboard(containers as Container[]);
      const severityBreakdown = wrapper.find('[data-test="security-severity-breakdown"]');

      expect(severityBreakdown.exists()).toBe(true);
      expect(severityBreakdown.findAll('[data-test="severity-row"]')[0].text()).toMatch(
        /Critical\s*1/,
      );
      expect(severityBreakdown.findAll('[data-test="severity-row"]')[1].text()).toMatch(/High\s*2/);
      expect(severityBreakdown.findAll('[data-test="severity-row"]')[2].text()).toMatch(
        /Medium\s*3/,
      );
      expect(severityBreakdown.findAll('[data-test="severity-row"]')[3].text()).toMatch(/Low\s*1/);
    });

    it('keeps the issue row at zero when no issues exist', async () => {
      const containers = [makeContainer({ bouncer: 'safe' })];
      const wrapper = await mountDashboard(containers);
      const headline = wrapper.get('[data-test="security-headline"]').text();
      expect(headline).toContain('0 of 1');
      expect(headline).toContain('1 Clean');
    });

    it('shows not scanned containers separately from clean in the coverage rows', async () => {
      const containers = [
        { ...makeContainer({ bouncer: 'safe', image: 'nginx' }), securityScanState: 'scanned' },
        {
          ...makeContainer({ id: 'c2', name: 'redis', image: 'redis', bouncer: 'safe' }),
          securityScanState: 'not-scanned',
        },
        {
          ...makeContainer({ id: 'c3', name: 'postgres', image: 'postgres', bouncer: 'blocked' }),
          securityScanState: 'scanned',
        },
      ] as Container[];
      const wrapper = await mountDashboard(containers);
      const headline = wrapper.get('[data-test="security-headline"]').text();
      expect(headline).toContain('1 of 3');
      expect(headline).toContain('1 Clean');
      expect(headline).toContain('1 Not Scanned');
    });

    it('shows the zero-image security state when no images are available', async () => {
      const wrapper = await mountDashboard([]);
      const securityWidget = wrapper.find('[data-widget-id="security-overview"]');

      expect(securityWidget.get('[data-test="security-empty"]').text()).toBe('No images');
    });
  });

  describe('server list', () => {
    it('includes Local when its watcher is configured', async () => {
      const wrapper = await mountDashboard(
        [makeContainer()],
        [],
        {},
        { watchers: [{ name: 'local' }] },
      );
      expect(wrapper.text()).toContain('Local');
    });

    it('does not render a connected local host without a configured watcher', async () => {
      const wrapper = await mountDashboard([makeContainer()]);
      const hostWidget = wrapper.find('[data-widget-id="host-status"]');

      expect(hostWidget.exists()).toBe(true);
      expect(hostWidget.text()).not.toContain('Local');
      expect(hostWidget.text()).not.toContain('Connected');
      expect(hostWidget.text()).not.toContain('docker.sock');
    });

    it('includes agents as remote hosts', async () => {
      const containers = [
        makeContainer({ server: 'Local' }),
        makeContainer({ id: 'c2', name: 'redis', server: 'agent-1' }),
      ];
      const agents = [{ name: 'agent-1', connected: true }];
      const wrapper = await mountDashboard(containers, agents);
      expect(wrapper.text()).toContain('agent-1');
    });

    it('shows disconnected status for offline agents', async () => {
      const agents = [{ name: 'offline-agent', connected: false }];
      const wrapper = await mountDashboard([], agents);
      expect(wrapper.text()).toContain('offline-agent');
      expect(wrapper.text()).toContain('Disconnected');
    });

    it('shows container counts per server', async () => {
      const containers = [
        makeContainer({ server: 'Local' }),
        makeContainer({ id: 'c2', name: 'redis', server: 'Local' }),
      ];
      const wrapper = await mountDashboard(containers, [], {}, { watchers: [{ name: 'local' }] });
      // "2 of 2 running" for Local (both running)
      expect(wrapper.text()).toContain('2 of 2 running');
    });

    it('shows agent host and port in host status rows', async () => {
      const wrapper = await mountDashboard(
        [makeContainer({ id: 'c2', name: 'worker', server: 'edge-1' })],
        [{ name: 'edge-1', connected: true, host: '10.0.0.11', port: 2376 }],
      );

      const hostWidget = wrapper.find('[data-widget-id="host-status"]');
      expect(hostWidget.text()).toContain('10.0.0.11:2376');
    });
  });

  describe('vulnerabilities list', () => {
    it('shows blocked containers as CRITICAL severity', async () => {
      const containers = [makeContainer({ bouncer: 'blocked', name: 'bad-container' })];
      const wrapper = await mountDashboard(containers);
      // Rendered label is translated (defect 3 fix) — the raw enum used to
      // leak into the DOM here; see DashboardSecurityOverviewWidget's
      // severityLabel().
      expect(wrapper.text()).toContain('Critical');
      expect(wrapper.text()).not.toContain('CRITICAL');
      expect(wrapper.text()).toContain('bad-container');
    });

    it('shows unsafe containers as HIGH severity', async () => {
      const containers = [makeContainer({ bouncer: 'unsafe', name: 'risky-one' })];
      const wrapper = await mountDashboard(containers);
      // Rendered label is translated (defect 3 fix) — the raw enum used to
      // leak into the DOM here; see DashboardSecurityOverviewWidget's
      // severityLabel().
      expect(wrapper.text()).toContain('High');
      expect(wrapper.text()).not.toContain('HIGH');
      expect(wrapper.text()).toContain('risky-one');
    });

    it('limits vulnerabilities to 5 entries', async () => {
      const containers = Array.from({ length: 8 }, (_, i) =>
        makeContainer({
          id: `c${i}`,
          name: `vuln-${i}`,
          bouncer: 'blocked',
        }),
      );
      const wrapper = await mountDashboard(containers);
      // Top Vulnerabilities section lists at most 5
      const vulnItems = wrapper.findAll('[data-test="vulnerability-row"]');
      expect(vulnItems.length).toBe(5);
    });

    it('applies shared scroll containment utilities to the top vulnerabilities list', async () => {
      const containers = Array.from({ length: 8 }, (_, i) =>
        makeContainer({
          id: `c${i}`,
          name: `vuln-${i}`,
          bouncer: 'blocked',
        }),
      );
      const wrapper = await mountDashboard(containers);
      const scrollViewport = wrapper.find('[data-widget-id="security-overview"] .overflow-y-auto');

      expect(scrollViewport.exists()).toBe(true);
      expect(scrollViewport.classes()).toContain('overscroll-contain');
      expect(scrollViewport.classes()).toContain('dd-scroll-stable');
      expect(scrollViewport.classes()).toContain('dd-touch-scroll');
    });

    it('shows an empty state when there are no security issues', async () => {
      const wrapper = await mountDashboard([makeContainer({ bouncer: 'safe' })]);
      const securityWidget = wrapper.find('[data-widget-id="security-overview"]');
      expect(securityWidget.text()).toContain('No vulnerabilities reported');
    });
  });

  describe('update breakdown', () => {
    it('counts major updates', async () => {
      const containers = [
        makeContainer({ updateKind: 'major', newTag: '2.0.0' }),
        makeContainer({ id: 'c2', name: 'redis', updateKind: 'major', newTag: '3.0.0' }),
      ];
      const wrapper = await mountDashboard(containers);
      // The breakdown grid has a "Major" label
      expect(wrapper.text()).toContain('Major');
    });

    it('counts all four update kinds', async () => {
      const containers = [
        makeContainer({ updateKind: 'major', newTag: '2.0.0' }),
        makeContainer({ id: 'c2', name: 'redis', updateKind: 'minor', newTag: '1.1.0' }),
        makeContainer({ id: 'c3', name: 'pg', updateKind: 'patch', newTag: '1.0.1' }),
        makeContainer({ id: 'c4', name: 'mongo', updateKind: 'digest', newTag: 'sha256:abc' }),
      ];
      const wrapper = await mountDashboard(containers);
      expect(wrapper.text()).toContain('Major');
      expect(wrapper.text()).toContain('Minor');
      expect(wrapper.text()).toContain('Patch');
      expect(wrapper.text()).toContain('Image update');
    });

    it('does not re-filter update kinds on unrelated renders', async () => {
      const containers = [
        makeContainer({ updateKind: 'major', newTag: '2.0.0' }),
        makeContainer({ id: 'c2', name: 'redis', updateKind: 'minor', newTag: '1.1.0' }),
        makeContainer({ id: 'c3', name: 'pg', updateKind: 'patch', newTag: '1.0.1' }),
        makeContainer({ id: 'c4', name: 'mongo', updateKind: 'digest', newTag: 'sha256:abc' }),
      ];
      const containerFilterSpy = vi.spyOn(containers, 'filter');
      try {
        const wrapper = await mountDashboard(containers);
        const initialFilterCalls = containerFilterSpy.mock.calls.length;

        await wrapper.find('[data-widget-id="stat-containers"]').trigger('dragstart');
        await flushPromises();

        expect(containerFilterSpy.mock.calls.length).toBe(initialFilterCalls);
      } finally {
        containerFilterSpy.mockRestore();
      }
    });

    it('shows an empty state when no updates are pending', async () => {
      const wrapper = await mountDashboard([makeContainer()]);
      const updateWidget = wrapper.find('[data-widget-id="update-breakdown"]');
      expect(updateWidget.text()).toContain('No updates to categorize');
    });

    it('renders update buckets when updates exist but kinds are unknown', async () => {
      const wrapper = await mountDashboard([
        makeContainer({
          id: 'c1',
          name: 'uncategorized',
          newTag: 'latest',
          updateKind: 'non-semver' as any,
        }),
      ]);
      const updateWidget = wrapper.find('[data-widget-id="update-breakdown"]');

      expect(updateWidget.text()).not.toContain('No updates to categorize');
      expect(updateWidget.text()).toContain('Major');
      expect(updateWidget.text()).toContain('Minor');
      expect(updateWidget.text()).toContain('Patch');
      expect(updateWidget.text()).toContain('Image update');
    });
  });

  describe('resource usage widget', () => {
    it('renders top cpu and memory containers from stats summary SSE stream', async () => {
      const wrapper = await mountDashboard(
        [makeContainer()],
        [],
        {},
        {
          statsSummary: {
            timestamp: '2026-03-14T10:00:00.000Z',
            watchedCount: 2,
            avgCpuPercent: 55.0,
            totalMemoryUsageBytes: 800,
            totalMemoryLimitBytes: 1_600,
            totalMemoryPercent: 50.0,
            topCpu: [
              {
                id: 'c2',
                name: 'db',
                cpuPercent: 80,
                memoryUsageBytes: 500,
                memoryLimitBytes: 1_000,
                memoryPercent: 50,
              },
              {
                id: 'c1',
                name: 'web',
                cpuPercent: 30,
                memoryUsageBytes: 300,
                memoryLimitBytes: 600,
                memoryPercent: 50,
              },
            ],
            topMemory: [
              {
                id: 'c2',
                name: 'db',
                cpuPercent: 80,
                memoryUsageBytes: 500,
                memoryLimitBytes: 1_000,
                memoryPercent: 50,
              },
              {
                id: 'c1',
                name: 'web',
                cpuPercent: 30,
                memoryUsageBytes: 300,
                memoryLimitBytes: 600,
                memoryPercent: 50,
              },
            ],
          },
        },
      );

      const resourceWidget = wrapper.find('[data-widget-id="resource-usage"]');
      expect(resourceWidget.text()).toContain('Resource usage');
      expect(resourceWidget.text()).toContain('Top CPU');
      expect(resourceWidget.text()).toContain('Top memory');
      expect(resourceWidget.text()).toContain('db');
      expect(resourceWidget.text()).toContain('web');
      expect(resourceWidget.text()).toContain('55.0%');
      expect(resourceWidget.text()).toContain('800 B of 1.6 KB (50.0%)');
    });

    it('renders widget with EMPTY_SUMMARY when summary is null on first render', async () => {
      // getStatsSummary rejects — summary remains null — widget gets EMPTY_SUMMARY
      mockGetStatsSummary.mockRejectedValue(new Error('not ready'));
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});

      const wrapper = await mountDashboard([makeContainer()]);

      const resourceWidget = wrapper.find('[data-widget-id="resource-usage"]');
      expect(resourceWidget.exists()).toBe(true);
      // With empty summary: 0% cpu, no memory limit, no containers in top lists
      expect(resourceWidget.text()).toContain('0.0%');
      expect(resourceWidget.text()).toContain('No live CPU data');
      expect(resourceWidget.text()).toContain('No live memory data');

      debugSpy.mockRestore();
    });
  });

  describe('dashboard widget ordering', () => {
    it('hydrates widget order from preferences', async () => {
      const { preferences } = await import('@/preferences/store');
      preferences.dashboard.widgetOrder = [
        'stat-containers',
        'stat-updates',
        'stat-security',
        'stat-registries',
        'host-status',
        'recent-updates',
        'security-overview',
        'resource-usage',
        'update-breakdown',
      ];

      const wrapper = await mountDashboard([makeContainer({ newTag: '2.0.0' })]);

      expect(wrapper.find('[data-widget-id="host-status"]').attributes('data-widget-order')).toBe(
        '4',
      );
      expect(
        wrapper.find('[data-widget-id="recent-updates"]').attributes('data-widget-order'),
      ).toBe('5');
      expect(
        wrapper.find('[data-widget-id="security-overview"]').attributes('data-widget-order'),
      ).toBe('6');
      expect(
        wrapper.find('[data-widget-id="resource-usage"]').attributes('data-widget-order'),
      ).toBe('7');
    });

    it('reorders widgets on drop and persists the new order', async () => {
      const wrapper = await mountDashboard([makeContainer({ newTag: '2.0.0' })]);
      (document.querySelector('[data-test="dashboard-edit-toggle"]') as HTMLButtonElement).click();
      await flushPromises();

      const draggedWidget = wrapper.find('[data-widget-id="update-breakdown"]');
      const targetWidget = wrapper.find('[data-widget-id="recent-updates"]');
      const dataTransfer = {
        setData: vi.fn(),
        getData: vi.fn(() => 'update-breakdown'),
        effectAllowed: 'move',
        dropEffect: 'move',
      };

      await draggedWidget.get('.drag-handle').trigger('pointerdown');
      await draggedWidget.trigger('dragstart', { dataTransfer });
      await targetWidget.trigger('dragover', { dataTransfer });
      await targetWidget.trigger('drop', { dataTransfer });
      await draggedWidget.trigger('dragend');

      expect(
        wrapper.find('[data-widget-id="update-breakdown"]').attributes('data-widget-order'),
      ).toBe('4');
      expect(
        wrapper.find('[data-widget-id="recent-updates"]').attributes('data-widget-order'),
      ).toBe('6');
      (document.querySelector('[data-test="dashboard-edit-toggle"]') as HTMLButtonElement).click();
      await flushPromises();
      const { flushPreferences } = await import('@/preferences/store');
      flushPreferences();
      const prefs = JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) || '{}');
      expect(prefs.dashboard.widgetOrder[4]).toBe('update-breakdown');
      expect(prefs.dashboard.widgetOrder[6]).toBe('recent-updates');
    });

    it('reorders stat cards on drop', async () => {
      const wrapper = await mountDashboard([makeContainer({ newTag: '2.0.0' })]);
      (document.querySelector('[data-test="dashboard-edit-toggle"]') as HTMLButtonElement).click();
      await flushPromises();

      const draggedStat = wrapper.find('[data-widget-id="stat-registries"]');
      const targetStat = wrapper.find('[data-widget-id="stat-containers"]');
      const dataTransfer = {
        setData: vi.fn(),
        getData: vi.fn(() => 'stat-registries'),
        effectAllowed: 'move',
        dropEffect: 'move',
      };

      await draggedStat.get('.drag-handle').trigger('pointerdown');
      await draggedStat.trigger('dragstart', { dataTransfer });
      await targetStat.trigger('dragover', { dataTransfer });
      await targetStat.trigger('drop', { dataTransfer });
      await draggedStat.trigger('dragend');

      expect(
        wrapper.find('[data-widget-id="stat-registries"]').attributes('data-widget-order'),
      ).toBe('2');
      expect(
        wrapper.find('[data-widget-id="stat-containers"]').attributes('data-widget-order'),
      ).toBe('3');
    });
  });

  describe('navigation', () => {
    it('renders View all links', async () => {
      const wrapper = await mountDashboard([makeContainer()]);
      const links = wrapper.findAll('button').filter((b) => b.text().includes('View all'));
      expect(links.length).toBeGreaterThanOrEqual(3);
    });

    it('routes stat cards to the expected pages', async () => {
      const wrapper = await mountDashboard([
        makeContainer({ updateKind: 'major', newTag: '2.0.0' }),
      ]);
      const statCards = wrapper.findAll('.stat-card');

      const containersCard = statCards.find((c) => c.text().includes('Containers'));
      await containersCard?.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith('/containers');

      const updatesCard = statCards.find((c) => c.text().includes('Updates available'));
      await updatesCard?.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith({
        path: '/containers',
        query: { filterKind: 'any' },
      });

      const securityCard = statCards.find((c) => c.text().includes('Security issues'));
      await securityCard?.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith('/security');

      const registriesCard = statCards.find((c) => c.text().includes('Registries'));
      await registriesCard?.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith('/registries');
    });

    it('ships Triggers and Watchers cards and Recent activity hidden', async () => {
      const wrapper = await mountDashboard([makeContainer()]);

      for (const id of ['stat-triggers', 'stat-watchers', 'recent-activity']) {
        expect(wrapper.get(`[data-widget-id="${id}"]`).attributes('style')).toContain(
          'display: none',
        );
      }
      expect(wrapper.get('[data-widget-id="stat-containers"]').attributes('style')).not.toContain(
        'display: none',
      );
      expect(mockGetAuditLog).not.toHaveBeenCalled();
    });

    it('shows the opt-in cards and Recent activity from the customize panel and deep-links them', async () => {
      const wrapper = await mountDashboard(
        [makeContainer({ updateKind: 'minor', newTag: '1.1.0' })],
        [],
        {},
        {
          triggers: [
            { type: 'docker', name: 'local' },
            { type: 'slack', name: 'ops' },
          ],
          watchers: [{ name: 'local' }],
        },
      );
      mockGetAuditLog.mockResolvedValue({
        entries: [
          {
            id: 'e1',
            timestamp: new Date().toISOString(),
            action: 'update-applied',
            containerName: 'nginx',
            status: 'success',
            triggerName: 'docker.local',
          },
        ],
      });
      (document.querySelector('[data-test="dashboard-edit-toggle"]') as HTMLButtonElement).click();
      await flushPromises();

      const panelLabels = wrapper.findAll('aside label');
      expect(panelLabels.length).toBeGreaterThan(0);
      for (const text of ['Triggers', 'Watchers', 'Recent activity']) {
        const label = panelLabels.find((candidate) => candidate.text().includes(text));
        expect(label, `${text} listed in the customize panel`).toBeTruthy();
        const checkbox = label!.get('input');
        expect((checkbox.element as HTMLInputElement).checked).toBe(false);
        await checkbox.setValue(true);
        await flushPromises();
      }
      (document.querySelector('[data-test="dashboard-edit-toggle"]') as HTMLButtonElement).click();
      await flushPromises();

      expect(mockGetAuditLog).toHaveBeenCalledWith({ limit: 10 });
      for (const id of ['stat-triggers', 'stat-watchers', 'recent-activity']) {
        expect(wrapper.get(`[data-widget-id="${id}"]`).attributes('style')).not.toContain(
          'display: none',
        );
      }

      const statCards = wrapper.findAll('.stat-card');
      const clickCard = async (label: string) =>
        statCards.find((card) => card.text().includes(label))?.trigger('click');
      await clickCard('Images');
      expect(mockRouterPush).toHaveBeenCalledWith('/images');
      await clickCard('Triggers');
      expect(mockRouterPush).toHaveBeenCalledWith('/triggers');
      await clickCard('Watchers');
      expect(mockRouterPush).toHaveBeenCalledWith('/watchers');

      const row = wrapper.get('[data-activity-row]');
      expect(row.text()).toContain('nginx');
      await row.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith({
        path: '/audit',
        query: { container: 'nginx' },
      });
    });

    it('routes update view-all buttons with has-update filter', async () => {
      const wrapper = await mountDashboard([
        makeContainer({ updateKind: 'minor', newTag: '1.2.0' }),
      ]);
      const recentUpdatesViewAll = wrapper
        .find('[data-widget-id="recent-updates"]')
        .findAll('button')
        .filter((b) => b.text().includes('View all'))[0];
      const updateBreakdownViewAll = wrapper
        .find('[data-widget-id="update-breakdown"]')
        .find('button');

      await recentUpdatesViewAll.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith({
        path: '/containers',
        query: { filterKind: 'any' },
      });

      await updateBreakdownViewAll.trigger('click');
      expect(mockRouterPush).toHaveBeenLastCalledWith({
        path: '/containers',
        query: { filterKind: 'any' },
      });
    });
  });

  describe('container service coverage guard', () => {
    beforeEach(() => {
      global.fetch = vi.fn();
    });

    it('fetches container groups', async () => {
      const { getContainerGroups } =
        await vi.importActual<typeof import('@/services/container')>('@/services/container');
      const groups = [{ name: 'core' }];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => groups,
      } as any);

      await expect(getContainerGroups()).resolves.toEqual(groups);
      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/groups', { credentials: 'include' });
    });

    it('throws when fetching container groups fails', async () => {
      const { getContainerGroups } =
        await vi.importActual<typeof import('@/services/container')>('@/services/container');
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Bad Gateway',
      } as any);

      await expect(getContainerGroups()).rejects.toThrow(
        'Failed to get container groups: Bad Gateway',
      );
    });
  });

  describe('dashboard update actions', () => {
    const pendingContainer = makeContainer({
      id: 'c-pending',
      name: 'nginx',
      newTag: '1.1.0',
      updateKind: 'minor',
    });

    const upToDateContainer = makeContainer({
      id: 'c-uptodate',
      name: 'redis',
      newTag: null,
      updateKind: null,
    });

    describe('localized real-service failures', () => {
      let previousLocale: typeof i18n.global.locale.value;
      let previousFetch: typeof fetch;

      beforeEach(async () => {
        previousLocale = i18n.global.locale.value;
        i18n.global.locale.value = 'fr';
        const service = await vi.importActual<typeof import('@/services/container-actions')>(
          '@/services/container-actions',
        );
        mockUpdateContainer.mockImplementation(service.updateContainer);
        mockUpdateContainers.mockImplementation(service.updateContainers);
        previousFetch = globalThis.fetch;
        globalThis.fetch = vi.fn();
      });

      afterEach(() => {
        i18n.global.locale.value = previousLocale;
        globalThis.fetch = previousFetch;
      });

      it.each(['single', 'bulk'])(
        'localizes a %s HTTP failure and recovers on retry',
        async (operation) => {
          const wrapper = await mountDashboard(
            [pendingContainer],
            [],
            {},
            { recentStatuses: { nginx: 'pending' } },
          );
          vi.mocked(fetch)
            .mockReset()
            .mockResolvedValueOnce(new Response('{broken', { status: 503 }));
          const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
          const confirm = useConfirmDialog();
          const selector =
            operation === 'single'
              ? '[data-test="dashboard-update-btn"]'
              : '[data-test="dashboard-update-all-btn"]';
          await wrapper.get(selector).trigger('click');
          await confirm.accept();
          await flushPromises();
          expect(wrapper.get('[data-test="dashboard-update-error"]').text()).toContain(
            operation === 'single'
              ? 'Impossible de mettre à jour nginx'
              : 'Impossible de mettre à jour tous les conteneurs',
          );
          expect(wrapper.get(selector).attributes('disabled')).toBeUndefined();
          expect(
            wrapper.get('[data-test="dashboard-update-btn"]').attributes('disabled'),
          ).toBeUndefined();

          vi.mocked(fetch).mockResolvedValueOnce(
            Response.json(
              operation === 'single'
                ? {}
                : {
                    message: 'Container update requests processed',
                    accepted: [
                      { containerId: 'c-pending', containerName: 'nginx', operationId: 'op-1' },
                    ],
                    rejected: [],
                  },
            ),
          );
          await wrapper.get(selector).trigger('click');
          await confirm.accept();
          await flushPromises();
          expect(wrapper.find('[data-test="dashboard-update-error"]').exists()).toBe(false);
          expect(fetch).toHaveBeenCalledTimes(2);
        },
      );

      it('preserves a real bulk HTTP diagnostic in the banner', async () => {
        const wrapper = await mountDashboard(
          [pendingContainer],
          [],
          {},
          { recentStatuses: { nginx: 'pending' } },
        );
        vi.mocked(fetch)
          .mockReset()
          .mockResolvedValueOnce(Response.json({ error: 'Queue unavailable' }, { status: 503 }));
        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        await wrapper.get('[data-test="dashboard-update-all-btn"]').trigger('click');
        await useConfirmDialog().accept();
        await flushPromises();
        expect(wrapper.get('[data-test="dashboard-update-error"]').text()).toBe(
          'Queue unavailable',
        );
        expect(
          wrapper.get('[data-test="dashboard-update-all-btn"]').attributes('disabled'),
        ).toBeUndefined();
      });

      it('preserves partial acceptance and per-item diagnostics from the real bulk service', async () => {
        const second = makeContainer({
          id: 'c-rejected',
          name: 'redis',
          newTag: '1.1.0',
          updateKind: 'minor',
        });
        const wrapper = await mountDashboard(
          [pendingContainer, second],
          [],
          {},
          { recentStatuses: { nginx: 'pending', redis: 'pending' } },
        );
        vi.mocked(fetch)
          .mockReset()
          .mockResolvedValueOnce(
            Response.json({
              message: 'Container update requests processed',
              accepted: [{ containerId: 'c-pending', containerName: 'nginx', operationId: 'op-1' }],
              rejected: [
                {
                  containerId: 'c-rejected',
                  containerName: 'redis',
                  statusCode: 409,
                  message: 'Registry unavailable',
                },
              ],
            }),
          );
        const initialFetchCount = mockGetAllContainers.mock.calls.length;
        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        await wrapper.get('[data-test="dashboard-update-all-btn"]').trigger('click');
        await useConfirmDialog().accept();
        await flushPromises();
        expect(wrapper.get('[data-test="dashboard-update-error"]').text()).toBe(
          'Registry unavailable',
        );
        expect(mockGetAllContainers.mock.calls.length).toBe(initialFetchCount + 1);
        expect(useToast().toasts.value.some((toast) => toast.tone === 'success')).toBe(true);
        expect(vi.mocked(fetch).mock.calls[0]![1]?.body).toBe(
          JSON.stringify({ containerIds: ['c-pending', 'c-rejected'] }),
        );
      });
    });

    it('shows Update button for containers with pending updates', async () => {
      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      const updateButtons = wrapper.findAll('[data-test="dashboard-update-btn"]');
      expect(updateButtons.length).toBeGreaterThan(0);
    });

    it('does not show Update button for containers without updates', async () => {
      const wrapper = await mountDashboard([upToDateContainer]);
      const updateButtons = wrapper.findAll('[data-test="dashboard-update-btn"]');
      expect(updateButtons.length).toBe(0);
    });

    it('shows Update All button when pending updates exist', async () => {
      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
      expect(updateAllBtn.exists()).toBe(true);
    });

    it('hides managed update controls and guards dashboard handlers in notify mode', async () => {
      mockUpdateMode.value = 'notify';
      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );

      expect(wrapper.find('[data-test="dashboard-update-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="dashboard-update-all-btn"]').exists()).toBe(false);

      const row = (wrapper.vm as any).recentUpdates[0];
      (wrapper.vm as any).confirmDashboardUpdate(row);
      (wrapper.vm as any).confirmDashboardUpdateAll();
      await flushPromises();

      expect(mockUpdateContainer).not.toHaveBeenCalled();
      expect(mockUpdateContainers).not.toHaveBeenCalled();
      expect((wrapper.vm as any).dashboardUpdateInProgress).toBeNull();
      expect((wrapper.vm as any).dashboardUpdateAllInProgress).toBe(false);
    });

    it('does not start a single dashboard update when mode changes to notify before confirmation', async () => {
      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        { recentStatuses: { nginx: 'pending' } },
      );
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      mockUpdateMode.value = 'notify';
      await confirm.accept();
      await flushPromises();

      expect(mockUpdateContainer).not.toHaveBeenCalled();
      expect((wrapper.vm as any).dashboardUpdateInProgress).toBeNull();
    });

    it('does not start dashboard update-all when mode changes to notify before confirmation', async () => {
      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        { recentStatuses: { nginx: 'pending' } },
      );
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-all-btn"]').trigger('click');
      mockUpdateMode.value = 'notify';
      await confirm.accept();
      await flushPromises();

      expect(mockUpdateContainers).not.toHaveBeenCalled();
      expect((wrapper.vm as any).dashboardUpdateAllInProgress).toBe(false);
    });

    it('does not show Update All button when no pending updates', async () => {
      const wrapper = await mountDashboard([upToDateContainer]);
      const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
      expect(updateAllBtn.exists()).toBe(false);
    });

    it('refreshes dashboard data after bulk update when one container update fails', async () => {
      const containers = [
        makeContainer({
          id: 'c-success-1',
          name: 'nginx',
          newTag: '1.1.0',
          updateKind: 'minor',
        }),
        makeContainer({
          id: 'c-fail',
          name: 'redis',
          image: 'redis',
          newTag: '7.1.0',
          updateKind: 'minor',
        }),
        makeContainer({
          id: 'c-success-2',
          name: 'postgres',
          image: 'postgres',
          newTag: '16.1.0',
          updateKind: 'minor',
        }),
      ];
      mockUpdateContainers.mockResolvedValue({
        message: 'Container update requests processed',
        accepted: [
          { containerId: 'c-success-1', containerName: 'nginx', operationId: 'op-1' },
          { containerId: 'c-success-2', containerName: 'postgres', operationId: 'op-2' },
        ],
        rejected: [
          {
            containerId: 'c-fail',
            containerName: 'redis',
            statusCode: 500,
            message: 'update exploded',
          },
        ],
      });

      const wrapper = await mountDashboard(
        containers,
        [],
        {},
        {
          recentStatuses: {
            nginx: 'pending',
            redis: 'pending',
            postgres: 'pending',
          },
        },
      );
      const initialFetchCount = mockGetAllContainers.mock.calls.length;
      const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await updateAllBtn.trigger('click');
      await confirm.accept();
      await flushPromises();

      expect(mockUpdateContainers).toHaveBeenCalledWith(['c-success-1', 'c-success-2', 'c-fail']);
      expect(mockUpdateContainer).not.toHaveBeenCalled();
      expect(mockGetAllContainers.mock.calls.length).toBe(initialFetchCount + 1);
    });

    it('sends dashboard update-all through the bulk update endpoint', async () => {
      const containers = [
        makeContainer({
          id: 'c-success-1',
          name: 'nginx',
          newTag: '1.1.0',
          updateKind: 'minor',
        }),
        makeContainer({
          id: 'c-fail',
          name: 'redis',
          image: 'redis',
          newTag: '7.1.0',
          updateKind: 'minor',
        }),
        makeContainer({
          id: 'c-success-2',
          name: 'postgres',
          image: 'postgres',
          newTag: '16.1.0',
          updateKind: 'minor',
        }),
      ];
      mockUpdateContainers.mockResolvedValue({
        message: 'Container update requests processed',
        accepted: [
          { containerId: 'c-success-1', containerName: 'nginx', operationId: 'op-1' },
          { containerId: 'c-success-2', containerName: 'postgres', operationId: 'op-2' },
        ],
        rejected: [
          {
            containerId: 'c-fail',
            containerName: 'redis',
            statusCode: 409,
            message: 'Container update already queued',
          },
        ],
      });

      const wrapper = await mountDashboard(
        containers,
        [],
        {},
        {
          recentStatuses: {
            nginx: 'pending',
            redis: 'pending',
            postgres: 'pending',
          },
        },
      );
      const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await updateAllBtn.trigger('click');
      await confirm.accept();
      await flushPromises();

      expect(mockUpdateContainers).toHaveBeenCalledWith(['c-success-1', 'c-success-2', 'c-fail']);
      expect(mockUpdateContainer).not.toHaveBeenCalled();
    });

    it('shows phase-only queue labels immediately after dashboard update all starts', async () => {
      const containers = [
        makeContainer({
          id: 'c-success-1',
          name: 'nginx',
          newTag: '1.1.0',
          updateKind: 'minor',
        }),
        makeContainer({
          id: 'c-success-2',
          name: 'postgres',
          image: 'postgres',
          newTag: '16.1.0',
          updateKind: 'minor',
        }),
      ];
      let resolveBatch: (() => void) | undefined;
      mockUpdateContainers.mockImplementation(
        (containerIds: string[]) =>
          new Promise((resolve) => {
            resolveBatch = () =>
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

      const wrapper = await mountDashboard(
        containers,
        [],
        {},
        {
          recentStatuses: {
            nginx: 'pending',
            postgres: 'pending',
          },
        },
      );
      const { mapApiContainers } = await import('@/utils/container-mapper');
      mockGetAllContainers.mockResolvedValueOnce([]);
      mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

      const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await updateAllBtn.trigger('click');
      void confirm.accept();
      await nextTick();

      const widgetText = wrapper.find('[data-widget-id="recent-updates"]').text();
      expect(widgetText).toContain('Updating');
      expect(widgetText).toContain('Queued');
      expect(widgetText).not.toContain('1 of 2');
      expect(widgetText).not.toContain('2 of 2');

      resolveBatch?.();
      await flushPromises();
    });

    it('keeps same-name containers on different servers distinct during dashboard update all sequencing', async () => {
      const containers = [
        makeContainer({
          id: 'c-local',
          identityKey: 'edge-a::watcher-a::nginx',
          name: 'nginx',
          server: 'Local',
          newTag: '1.1.0',
          updateKind: 'minor',
        }),
        makeContainer({
          id: 'c-edge',
          identityKey: 'edge-b::watcher-b::nginx',
          name: 'nginx',
          server: 'edge-1',
          newTag: '1.1.0',
          updateKind: 'minor',
        }),
      ];
      mockUpdateContainer.mockResolvedValue({});

      const wrapper = await mountDashboard(
        containers,
        [],
        {},
        {
          recentStatuses: {
            nginx: 'pending',
          },
        },
      );
      const { mapApiContainers } = await import('@/utils/container-mapper');
      mockGetAllContainers.mockResolvedValueOnce([]);
      mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

      const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await updateAllBtn.trigger('click');
      await confirm.accept();
      await flushPromises();

      expect(mockUpdateContainers).toHaveBeenCalledWith(['c-local', 'c-edge']);
      expect(mockUpdateContainer).not.toHaveBeenCalled();

      const widgetText = wrapper.find('[data-widget-id="recent-updates"]').text();
      expect(widgetText).toContain('Updating');
      expect(widgetText).toContain('Queued');
      expect(widgetText).not.toContain('1 of 2');
      expect(widgetText).not.toContain('2 of 2');
    });

    it('advances the dashboard queue label when the next bulk update becomes active', async () => {
      vi.useFakeTimers();
      try {
        const firstPendingContainer = makeContainer({
          id: 'c-success-1',
          name: 'nginx',
          newTag: '1.1.0',
          updateKind: 'minor',
        });
        const secondPendingContainer = makeContainer({
          id: 'c-success-2',
          name: 'postgres',
          image: 'postgres',
          newTag: '16.1.0',
          updateKind: 'minor',
        });
        const secondUpdatingContainer = makeContainer({
          id: 'c-success-2',
          name: 'postgres',
          image: 'postgres',
          newTag: null,
          updateKind: null,
          status: 'stopped',
        });
        const firstUpdatedContainer = makeContainer({
          id: 'c-success-1',
          name: 'nginx',
          newTag: null,
          updateKind: null,
        });
        mockUpdateContainer.mockResolvedValue({});

        const wrapper = await mountDashboard(
          [firstPendingContainer, secondPendingContainer],
          [],
          {},
          {
            recentStatuses: {
              nginx: 'pending',
              postgres: 'pending',
            },
          },
        );
        const { mapApiContainers } = await import('@/utils/container-mapper');

        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        mockGetAllContainers.mockResolvedValueOnce([
          firstUpdatedContainer,
          secondUpdatingContainer,
        ]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([
          firstUpdatedContainer,
          secondUpdatingContainer,
        ]);

        const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();

        await updateAllBtn.trigger('click');
        await confirm.accept();
        await flushPromises();

        vi.advanceTimersByTime(2_000);
        await flushPromises();

        // The poll refetch has landed; the server now reports the second
        // container's operation as in progress.
        seedOperation(
          getActivePinia()!,
          { id: 'c-success-2', identityKey: secondUpdatingContainer.identityKey, name: 'postgres' },
          {
            operationId: 'op-2',
            status: 'in-progress',
            fromVersion: '15.0.0',
            toVersion: '16.1.0',
          },
        );
        await flushPromises();

        const widgetText = wrapper.find('[data-widget-id="recent-updates"]').text();
        expect(widgetText).toContain('Updating');
        expect(widgetText).not.toContain('Queued');
        expect(widgetText).not.toContain('2 of 2');
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows an inline error when a single dashboard update fails', async () => {
      mockUpdateContainer.mockRejectedValueOnce(new Error('update exploded'));
      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      await confirm.accept();
      await flushPromises();

      const updateError = wrapper.find('[data-test="dashboard-update-error"]');
      expect(updateError.exists()).toBe(true);
      expect(updateError.text()).toContain('update exploded');
    });

    it('does not submit a single dashboard update for a hard-blocked row', async () => {
      const hardBlockedContainer = makeContainer({
        id: 'c-blocked',
        name: 'blocked-nginx',
        newTag: '2.0.0',
        updateKind: 'major',
        updateEligibility: {
          eligible: false,
          evaluatedAt: '2026-04-01T00:00:00.000Z',
          blockers: [
            {
              reason: 'last-update-rolled-back',
              severity: 'hard',
              message: 'Last update attempt rolled back.',
              actionable: true,
            },
          ],
        },
      });
      const wrapper = await mountDashboard(
        [hardBlockedContainer],
        [],
        {},
        {
          recentStatuses: { 'blocked-nginx': 'pending' },
        },
      );
      const row = (wrapper.vm as any).recentUpdates[0];
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      (wrapper.vm as any).confirmDashboardUpdate(row);
      await confirm.accept();
      await flushPromises();

      expect(mockUpdateContainer).not.toHaveBeenCalled();
    });

    it('warns before manually overriding a maturity-blocked update from the dashboard', async () => {
      const maturingContainer = makeContainer({
        id: 'c-maturing',
        name: 'maturing-nginx',
        newTag: '2.0.0',
        updateKind: 'major',
        updatePolicyState: 'maturity-blocked',
        updateEligibility: {
          eligible: false,
          evaluatedAt: '2026-07-12T12:00:00.000Z',
          blockers: [
            {
              reason: 'maturity-not-reached',
              severity: 'soft',
              message: 'Update is still maturing for 3 more days.',
              actionable: true,
              liftableAt: '2026-07-15T12:00:00.000Z',
            },
          ],
        },
      });
      const wrapper = await mountDashboard([maturingContainer]);
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');

      expect(confirm.current.value?.message).toContain('Update is still maturing for 3 more days.');
      expect(confirm.current.value?.acceptLabel).toBe('Update anyway');
      expect(confirm.current.value?.link?.href).toBe(
        'https://getdrydock.com/docs/configuration/actions/update-eligibility#reasons-reference',
      );
      expect(confirm.current.value?.link?.label).toBe('Learn more');
    });

    it('shows the shared update-started toast when a single dashboard update starts successfully', async () => {
      mockUpdateContainer.mockResolvedValueOnce({});
      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();
      const { toasts } = useToast();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');

      expect(confirm.current.value?.link).toBeUndefined();

      await confirm.accept();
      await flushPromises();

      expect(
        toasts.value.some(
          (toast) => toast.tone === 'success' && toast.title === 'Update started: nginx',
        ),
      ).toBe(true);
    });

    it('refreshes immediately and removes a stale dashboard row when update reports no update available', async () => {
      mockUpdateContainer.mockRejectedValueOnce(
        new Error('No update available for this container'),
      );

      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      const initialFetchCount = mockGetAllContainers.mock.calls.length;
      mockGetAllContainers.mockResolvedValueOnce([upToDateContainer]);
      mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([upToDateContainer]);

      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      expect(wrapper.findAll('[data-test="dashboard-update-btn"]')).toHaveLength(1);

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      await confirm.accept();
      await flushPromises();

      expect(mockGetAllContainers.mock.calls.length).toBe(initialFetchCount + 1);
      expect(wrapper.findAll('[data-test="dashboard-update-btn"]')).toHaveLength(0);
      expect(wrapper.find('[data-test="dashboard-update-error"]').exists()).toBe(false);
      expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain(
        'No updates available',
      );
    });

    it('shows an info toast when a dashboard update is already up to date', async () => {
      mockUpdateContainer.mockRejectedValueOnce(
        new Error('No update available for this container'),
      );

      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      mockGetAllContainers.mockResolvedValueOnce([upToDateContainer]);
      mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([upToDateContainer]);

      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();
      const { toasts } = useToast();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      await confirm.accept();
      await flushPromises();

      expect(
        toasts.value.some(
          (toast) => toast.tone === 'info' && toast.title === 'Already up to date: nginx',
        ),
      ).toBe(true);
    });

    it('keeps a live dashboard row in Updating while the backend reports an in-progress operation', async () => {
      const updatingContainer = makeContainer({
        id: 'c-pending',
        name: 'nginx',
        newTag: null,
        updateKind: null,
        status: 'stopped',
      });

      const wrapper = await mountDashboard([updatingContainer]);
      seedOperation(
        getActivePinia()!,
        { id: 'c-pending', identityKey: updatingContainer.identityKey, name: 'nginx' },
        { operationId: 'op-1', status: 'in-progress', fromVersion: '1.0.0', toVersion: '1.1.0' },
      );
      await flushPromises();

      const widget = wrapper.find('[data-widget-id="recent-updates"]');
      expect(widget.text()).toContain('Updating');
      expect(widget.find('[data-test="dashboard-update-btn"]').exists()).toBe(false);
    });

    it('renders persisted backend queue labels after a dashboard reload', async () => {
      const queuedFirstContainer = makeContainer({
        id: 'c-first',
        name: 'nginx',
        newTag: null,
        updateKind: null,
        status: 'stopped',
      });
      const queuedSecondContainer = makeContainer({
        id: 'c-second',
        name: 'postgres',
        image: 'postgres',
        newTag: null,
        updateKind: null,
        status: 'stopped',
      });

      const wrapper = await mountDashboard([queuedFirstContainer, queuedSecondContainer]);
      seedOperation(
        getActivePinia()!,
        { id: 'c-first', identityKey: queuedFirstContainer.identityKey, name: 'nginx' },
        {
          operationId: 'op-1',
          status: 'queued',
          fromVersion: '1.0.0',
          toVersion: '1.1.0',
          batchId: 'batch-1',
          queuePosition: 1,
          queueTotal: 2,
        },
      );
      seedOperation(
        getActivePinia()!,
        { id: 'c-second', identityKey: queuedSecondContainer.identityKey, name: 'postgres' },
        {
          operationId: 'op-2',
          status: 'queued',
          fromVersion: '15.0.0',
          toVersion: '16.1.0',
          batchId: 'batch-1',
          queuePosition: 2,
          queueTotal: 2,
        },
      );
      await flushPromises();

      const widgetText = wrapper.find('[data-widget-id="recent-updates"]').text();
      expect(widgetText).toContain('Queued');
      expect(widgetText).not.toContain('Updating 1 of 2');
      expect(widgetText).not.toContain('Queued 2 of 2');
    });

    it('keeps a dashboard row visible as updating until the container reappears', async () => {
      vi.useFakeTimers();
      try {
        const updatedContainer = makeContainer({
          id: 'c-pending-recreated',
          identityKey: pendingContainer.identityKey,
          name: pendingContainer.name,
          newTag: null,
          updateKind: null,
        });
        mockUpdateContainer.mockResolvedValueOnce({});

        const wrapper = await mountDashboard(
          [pendingContainer],
          [],
          {},
          {
            recentStatuses: { nginx: 'pending' },
          },
        );
        const { mapApiContainers } = await import('@/utils/container-mapper');

        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();

        await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
        await confirm.accept();
        await flushPromises();

        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');

        mockGetAllContainers.mockResolvedValueOnce([updatedContainer]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([updatedContainer]);

        vi.advanceTimersByTime(2_000);
        await flushPromises();

        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).not.toContain('Updating');
        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain(
          'No updates available',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('backs off dashboard pending-update polling when only ghost updating rows remain', async () => {
      vi.useFakeTimers();
      try {
        mockUpdateContainer.mockResolvedValueOnce({});

        const wrapper = await mountDashboard(
          [pendingContainer],
          [],
          {},
          {
            recentStatuses: { nginx: 'pending' },
          },
        );
        const { mapApiContainers } = await import('@/utils/container-mapper');

        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();

        await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
        await confirm.accept();
        await flushPromises();

        const fetchCountAfterImmediateRefresh = mockGetAllContainers.mock.calls.length;

        vi.advanceTimersByTime(2_000);
        await flushPromises();
        expect(mockGetAllContainers.mock.calls.length).toBe(fetchCountAfterImmediateRefresh + 1);

        vi.advanceTimersByTime(2_000);
        await flushPromises();
        expect(mockGetAllContainers.mock.calls.length).toBe(fetchCountAfterImmediateRefresh + 1);

        vi.advanceTimersByTime(2_000);
        await flushPromises();
        expect(mockGetAllContainers.mock.calls.length).toBe(fetchCountAfterImmediateRefresh + 2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows an inline error when update failure only contains the stale-update text as a substring', async () => {
      mockUpdateContainer.mockRejectedValueOnce(
        new Error('Proxy error: No update available for this container'),
      );

      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      const initialFetchCount = mockGetAllContainers.mock.calls.length;
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      await confirm.accept();
      await flushPromises();

      expect(mockGetAllContainers.mock.calls.length).toBe(initialFetchCount);
      const updateError = wrapper.find('[data-test="dashboard-update-error"]');
      expect(updateError.exists()).toBe(true);
      expect(updateError.text()).toContain('Proxy error: No update available for this container');
    });

    it('clears dashboard update error after a successful retry', async () => {
      mockUpdateContainer
        .mockRejectedValueOnce(new Error('temporary failure'))
        .mockResolvedValueOnce({});

      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        {
          recentStatuses: { nginx: 'pending' },
        },
      );
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      await confirm.accept();
      await flushPromises();
      expect(wrapper.find('[data-test="dashboard-update-error"]').exists()).toBe(true);

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      await confirm.accept();
      await flushPromises();
      expect(wrapper.find('[data-test="dashboard-update-error"]').exists()).toBe(false);
    });

    it('shows the shared batch update-started toast from dashboard update all', async () => {
      const containers = [
        makeContainer({
          id: 'c-success-1',
          name: 'nginx',
          newTag: '1.1.0',
          updateKind: 'minor',
        }),
        makeContainer({
          id: 'c-success-2',
          name: 'postgres',
          image: 'postgres',
          newTag: '16.1.0',
          updateKind: 'minor',
        }),
      ];
      mockUpdateContainer.mockResolvedValue({});

      const wrapper = await mountDashboard(
        containers,
        [],
        {},
        {
          recentStatuses: {
            nginx: 'pending',
            postgres: 'pending',
          },
        },
      );
      const updateAllBtn = wrapper.find('[data-test="dashboard-update-all-btn"]');
      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();
      const { toasts } = useToast();

      await updateAllBtn.trigger('click');
      await confirm.accept();
      await flushPromises();

      expect(
        toasts.value.some(
          (toast) => toast.tone === 'success' && toast.title === 'Queued updates for 2 containers',
        ),
      ).toBe(true);
    });

    it('shows the Updating badge immediately on click before the API call resolves (Fix A optimistic state)', async () => {
      // Defect 1: the badge was only rendered after capturePendingDashboardRows ran
      // post-fetch, meaning a full round-trip elapsed before the row showed any
      // in-progress indicator. dashboardUpdatingById should be set synchronously
      // on the accept handler before the API call, so nextTick is enough.
      let resolveUpdate: (() => void) | undefined;
      mockUpdateContainer.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveUpdate = resolve;
          }),
      );

      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        { recentStatuses: { nginx: 'pending' } },
      );

      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      // Accept synchronously — do NOT await so the API promise stays pending
      void confirm.accept();
      await nextTick();

      // The Updating badge should appear before the API resolves
      const widgetText = wrapper.find('[data-widget-id="recent-updates"]').text();
      expect(widgetText).toContain('Updating');

      // Cleanup: resolve the pending promise
      resolveUpdate?.();
      await flushPromises();
    });

    it('clears optimistic updating state when the API returns stale/up-to-date', async () => {
      // Optimistic state should be removed when the operation resolves as stale
      // so the row returns to its normal pending state rather than staying stuck
      // showing an "Updating" badge.
      mockUpdateContainer.mockRejectedValueOnce(
        new Error('No update available for this container'),
      );

      const wrapper = await mountDashboard(
        [pendingContainer],
        [],
        {},
        { recentStatuses: { nginx: 'pending' } },
      );
      mockGetAllContainers.mockResolvedValueOnce([pendingContainer]);
      mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: { nginx: 'pending' } });
      const { mapApiContainers } = await import('@/utils/container-mapper');
      (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([pendingContainer]);

      const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
      const confirm = useConfirmDialog();

      await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
      await confirm.accept();
      await flushPromises();

      // After stale response, the row should no longer show Updating
      const widgetText = wrapper.find('[data-widget-id="recent-updates"]').text();
      expect(widgetText).not.toContain('Updating');
    });

    it('prunes ghost updating row immediately when a terminal SSE operation phase fires (Fix B)', async () => {
      // Defect 2: ghost rows persisted until the Docker watcher rescanned and the
      // new container id appeared in the live list. The terminal SSE phase should
      // prune the ghost immediately without waiting for watcher rediscovery.
      vi.useFakeTimers();
      try {
        mockUpdateContainer.mockResolvedValueOnce({});

        const wrapper = await mountDashboard(
          [pendingContainer],
          [],
          {},
          { recentStatuses: { nginx: 'pending' } },
        );
        const { mapApiContainers } = await import('@/utils/container-mapper');

        // After update accepted: containers list is empty (container being recreated)
        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();

        await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
        await confirm.accept();
        await flushPromises();

        // Ghost row should be visible at this point
        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');

        // Fire a terminal SSE event for this container — succeeded phase
        useEventStreamStore().publish('update-operation-changed', {
          containerId: pendingContainer.id,
          containerName: pendingContainer.name,
          status: 'succeeded',
          phase: 'succeeded',
        });
        await nextTick();

        // Ghost should be pruned immediately without waiting for watcher rediscovery
        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).not.toContain('Updating');
        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain(
          'No updates available',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not prune ghost rows for non-terminal SSE operation phases', async () => {
      // In-progress phases like old-stopped should not trigger ghost pruning —
      // only terminal statuses (succeeded, failed, rolled-back) should.
      vi.useFakeTimers();
      try {
        mockUpdateContainer.mockResolvedValueOnce({});

        const wrapper = await mountDashboard(
          [pendingContainer],
          [],
          {},
          { recentStatuses: { nginx: 'pending' } },
        );
        const { mapApiContainers } = await import('@/utils/container-mapper');

        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();

        await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
        await confirm.accept();
        await flushPromises();

        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');

        // Fire a non-terminal in-progress phase
        useEventStreamStore().publish('update-operation-changed', {
          containerId: pendingContainer.id,
          containerName: pendingContainer.name,
          status: 'in-progress',
          phase: 'old-stopped',
        });
        await nextTick();

        // Ghost should still be visible
        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');
      } finally {
        vi.useRealTimers();
      }
    });

    it('prunes ghost by newContainerId when terminal SSE carries a recreated container id', async () => {
      // When a container is updated, Docker recreates it with a new id. The SSE
      // payload's newContainerId should match the ghost row's key so the ghost
      // is pruned even if containerId no longer matches.
      vi.useFakeTimers();
      try {
        mockUpdateContainer.mockResolvedValueOnce({});

        const wrapper = await mountDashboard(
          [pendingContainer],
          [],
          {},
          { recentStatuses: { nginx: 'pending' } },
        );
        const { mapApiContainers } = await import('@/utils/container-mapper');

        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();

        await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
        await confirm.accept();
        await flushPromises();

        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');

        // Terminal SSE with newContainerId (the recreated container's id)
        useEventStreamStore().publish('update-operation-changed', {
          containerId: 'old-id',
          newContainerId: pendingContainer.identityKey,
          containerName: pendingContainer.name,
          status: 'succeeded',
          phase: 'succeeded',
        });
        await nextTick();

        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).not.toContain('Updating');
      } finally {
        vi.useRealTimers();
      }
    });

    it('still calls pruneGhostsForOperation even when no toast fires for untracked operation', async () => {
      vi.useFakeTimers();
      try {
        mockUpdateContainer.mockResolvedValueOnce({});

        const wrapper = await mountDashboard(
          [pendingContainer],
          [],
          {},
          { recentStatuses: { nginx: 'pending' } },
        );
        const { mapApiContainers } = await import('@/utils/container-mapper');
        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();
        await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
        await confirm.accept();
        await flushPromises();

        // Ghost row visible
        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');

        const { toasts } = useToast();
        const maxIdBefore = Math.max(-1, ...toasts.value.map((t) => t.id));

        // Fire terminal SSE for a completely different container — toast should NOT fire,
        // but the ghost pruning for our container should still remain (unrelated id won't match)
        useEventStreamStore().publish('update-operation-changed', {
          containerId: 'completely-unrelated-id',
          containerName: 'completely-unrelated-name',
          status: 'succeeded',
          phase: 'succeeded',
        });
        await nextTick();

        // No toast for untracked operation
        expect(toasts.value.filter((t) => t.id > maxIdBefore)).toHaveLength(0);
        // Ghost for our container should still be visible (unrelated event shouldn't prune it)
        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Defect 1: watch(containers, ...) with no { deep: true } and no length
  // source only fires on a full containers.value = reassignment. Both
  // watchers below only ran after applyFetchedDashboardData (initial load,
  // dd:sse-resync-required, or a TTL-guarded reconnect refresh) and never
  // after the SSE patch pipeline's routine in-place container mutations
  // (splice/push/Object.assign/direct field writes in useDashboardData.ts),
  // which is the normal way containers.value actually changes.
  describe('pending ghost row pruning via in-place SSE add (defect 1, watcher at :497)', () => {
    it('prunes a ghost updating row the instant the recreated container reappears via dd:sse-container-added, without waiting for the next background poll', async () => {
      vi.useFakeTimers();
      try {
        const pending = makeContainer({
          id: 'c-pending-2',
          name: 'api',
          newTag: '2.0.0',
          updateKind: 'minor',
        });
        const recreated = makeContainer({
          id: 'c-pending-2-recreated',
          identityKey: pending.identityKey,
          name: pending.name,
          newTag: null,
          updateKind: null,
        });
        mockUpdateContainer.mockResolvedValueOnce({});

        const wrapper = await mountDashboard(
          [pending],
          [],
          {},
          { recentStatuses: { api: 'pending' } },
        );

        // The immediate background refetch inside confirmDashboardUpdate's
        // onAccepted returns an empty list -- the container has disappeared
        // mid-recreate -- so capturePendingDashboardRows captures a ghost row.
        const { mapApiContainers, mapApiContainer } = await import('@/utils/container-mapper');
        mockGetAllContainers.mockResolvedValueOnce([]);
        mockGetContainerRecentStatus.mockResolvedValueOnce({ statuses: {} });
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);

        const { useConfirmDialog } = await import('@/composables/useConfirmDialog');
        const confirm = useConfirmDialog();

        await wrapper.find('[data-test="dashboard-update-btn"]').trigger('click');
        await confirm.accept();
        await flushPromises();

        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).toContain('Updating');

        // Reintroduce the recreated container via the SSE add stream -- an
        // in-place Array.prototype.push onto containers.value inside
        // applyDashboardContainerPatch, never a containers.value =
        // reassignment. Deliberately never advance the fake timers, so the
        // 2s background poll (which WOULD reload via a full reassignment,
        // and already correctly triggers a reference-only watch) never runs
        // -- only the SSE-driven push can be responsible for any pruning
        // observed below.
        (mapApiContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(recreated);
        globalThis.dispatchEvent(new CustomEvent('dd:sse-container-added', { detail: recreated }));
        await flushPromises();

        expect(wrapper.find('[data-widget-id="recent-updates"]').text()).not.toContain('Updating');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('operation display hold reconciliation after a container-list fetch', () => {
    it('does not inherit a list-seeded batch id or queue position into a retry hold', async () => {
      const container = makeContainer({
        id: 'c1',
        name: 'nginx',
        identityKey: '::local::nginx',
      });
      seedOperation(getActivePinia()!, container, {
        operationId: 'op-old',
        batchId: 'old-batch',
        queuePosition: 2,
        queueTotal: 3,
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-10-21T00:00:00.000Z',
      });
      await mountDashboard([container]);

      const { useOperationDisplayHold } = await import('@/composables/useOperationDisplayHold');
      const { heldOperations } = useOperationDisplayHold();

      useEventStreamStore().publish('update-operation-changed', {
        operationId: 'op-retry',
        containerId: 'c1',
        containerName: 'nginx',
        status: 'in-progress',
        phase: 'pulling',
      });
      await flushPromises();

      const hold = heldOperations.value.get('op-retry');
      expect(hold).toBeDefined();
      expect(hold!.operation.batchId).toBeUndefined();
      expect(hold!.operation.queuePosition).toBeUndefined();
      expect(hold!.operation.queueTotal).toBeUndefined();
    });

    it('keeps batch and queue fields across events for the same operation', async () => {
      const container = makeContainer({ id: 'c1', name: 'nginx', identityKey: '::local::nginx' });
      await mountDashboard([container]);

      const { useOperationDisplayHold } = await import('@/composables/useOperationDisplayHold');
      const { heldOperations } = useOperationDisplayHold();
      const payload = {
        operationId: 'op-same',
        containerId: 'c1',
        containerName: 'nginx',
        status: 'queued',
        phase: 'queued',
        batchId: 'batch-1',
        queuePosition: 1,
        queueTotal: 2,
      };
      useEventStreamStore().publish('update-operation-changed', payload);
      await flushPromises();
      useEventStreamStore().publish('update-operation-changed', {
        operationId: 'op-same',
        containerId: 'c1',
        status: 'in-progress',
      });
      await flushPromises();

      const hold = heldOperations.value.get('op-same');
      expect(hold!.operation.status).toBe('in-progress');
      expect(hold!.operation.batchId).toBe('batch-1');
      expect(hold!.operation.queuePosition).toBe(1);
    });

    // The store merges an event over the stored operation, so an event without
    // phase/batch fields wipes them. The hold has to read the stored operation
    // before that happens, even though main.ts starts the store before any view
    // mounts and subscribes.
    it('hands the hold the pre-event operation although the operations store subscribed first', async () => {
      const container = makeContainer({ id: 'c1', name: 'nginx', identityKey: '::local::nginx' });
      const store = useOperationStore();
      store.start();
      try {
        await mountDashboard([container]);
        store.applyOperationChanged({
          operationId: 'op-order',
          containerId: 'c1',
          containerName: 'nginx',
          batchId: 'batch-9',
          queuePosition: 2,
          queueTotal: 4,
          status: 'in-progress',
          phase: 'health-gate',
        });

        useEventStreamStore().publish('update-operation-changed', {
          operationId: 'op-order',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
        });
        await flushPromises();

        const { useOperationDisplayHold } = await import('@/composables/useOperationDisplayHold');
        const hold = useOperationDisplayHold().heldOperations.value.get('op-order');
        expect(hold!.operation).toMatchObject({
          phase: 'health-gate',
          batchId: 'batch-9',
          queuePosition: 2,
          queueTotal: 4,
        });
        // ...and the store still applied the event afterwards.
        expect(store.byId['op-order']).toMatchObject({ status: 'in-progress', phase: undefined });
      } finally {
        store.stop();
      }
    });

    it('folds a stale hold when the next fetch reports no active operation for the container', async () => {
      vi.useFakeTimers();
      try {
        const container = makeContainer({ id: 'c1', name: 'nginx', identityKey: '::local::nginx' });
        await mountDashboard([container]);

        const { useOperationDisplayHold } = await import('@/composables/useOperationDisplayHold');
        const { heldOperations } = useOperationDisplayHold();

        // Active-status SSE creates a ~10-minute hold (OPERATION_ACTIVE_HOLD_MS)
        // via DashboardView's own applyDashboardOperationSse handler.
        useEventStreamStore().publish('update-operation-changed', {
          operationId: 'op-1',
          containerId: 'c1',
          containerName: 'nginx',
          status: 'in-progress',
          phase: 'pulling',
        });
        await flushPromises();

        const holdAfterCreate = heldOperations.value.get('op-1');
        expect(holdAfterCreate).toBeDefined();
        expect(holdAfterCreate!.displayUntil - Date.now()).toBeGreaterThan(60_000);

        // A missed terminal event: the list now reports no operation. A
        // resync-driven refetch must reconcile the hold right after it lands.
        const { mapApiContainers } = await import('@/utils/container-mapper');
        (mapApiContainers as ReturnType<typeof vi.fn>).mockReturnValueOnce([{ ...container }]);
        globalThis.dispatchEvent(new CustomEvent('dd:sse-resync-required'));
        await vi.advanceTimersByTimeAsync(1_100);
        await flushPromises();

        const holdAfterFetch = heldOperations.value.get('op-1');
        expect(holdAfterFetch).toBeDefined();
        expect(holdAfterFetch!.displayUntil - Date.now()).toBeLessThanOrEqual(1_500);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
