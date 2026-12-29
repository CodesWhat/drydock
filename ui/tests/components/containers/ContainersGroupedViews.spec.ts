import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, nextTick, onMounted, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import AppIconButton from '@/components/AppIconButton.vue';
import CopyableTag from '@/components/CopyableTag.vue';
import ContainersGroupedViews from '@/components/containers/ContainersGroupedViews.vue';
import DataTable from '@/components/DataTable.vue';
import { useColumnVisibility } from '@/composables/useColumnVisibility';
import {
  resetContainerSelectionState,
  useContainerSelection,
} from '@/composables/useContainerSelection';
import { resetDependencyGraphState, useDependencyGraph } from '@/composables/useDependencyGraph';
import { useToast } from '@/composables/useToast';
import { useUpdateBatches } from '@/composables/useUpdateBatches';
import { useEventStreamStore } from '@/stores/eventStream';
import { useOperationStore } from '@/stores/operations';
import type { Container, DependencyGraph } from '@/types/container';
import {
  expectContainerQuickLinks,
  QUICK_LINK_SELECTOR,
  quickLinkTestIds,
} from '../../helpers/containerQuickLinks';
import { mountWithPlugins } from '../../helpers/mount';
import { seedOperation } from '../../helpers/operations';

const mocked = vi.hoisted(() => ({
  context: null as any,
}));

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => mocked.context,
}));

const DataTableStub = defineComponent({
  props: [
    'columns',
    'hiddenColumnKeys',
    'rows',
    'rowClass',
    'rowClickable',
    'fullWidthRow',
    'rowKey',
    'virtualScroll',
    'virtualMaxHeight',
    'rowHeight',
    'maxHeight',
    'preferCards',
    'hoistCardSort',
  ],
  emits: ['update:sort-key', 'update:sort-asc', 'update:card-reflow-forced', 'row-click'],
  setup(props, { emit }) {
    const isFullWidth = (row: Record<string, unknown>) =>
      typeof props.fullWidthRow === 'function' ? props.fullWidthRow(row) : false;
    const isClickable = (row: Record<string, unknown>) =>
      typeof props.rowClickable === 'function' ? props.rowClickable(row) : true;
    const keyFor = (row: Record<string, unknown>) => {
      if (typeof props.rowKey === 'function') {
        return props.rowKey(row);
      }
      if (typeof props.rowKey === 'string' && row[props.rowKey] != null) {
        return row[props.rowKey];
      }
      return row.name;
    };

    onMounted(() => {
      emit('update:sort-key', 'status');
      emit('update:sort-asc', false);
      if (Array.isArray(props.rows)) {
        const firstClickable = props.rows.find(
          (row: Record<string, unknown>) => !isFullWidth(row) && isClickable(row),
        );
        if (firstClickable) {
          emit('row-click', firstClickable);
        }
      }
    });

    return {
      isFullWidth,
      isClickable,
      keyFor,
    };
  },
  template: `
    <div class="data-table-stub" :data-hidden-column-keys="JSON.stringify(hiddenColumnKeys || [])">
      <div class="header-icon-stub"><slot name="header-icon" /></div>
      <div
        v-for="row in rows"
        :key="keyFor(row)"
        :class="[
          isFullWidth(row) ? 'full-row-stub' : 'table-row-stub',
          !isFullWidth(row) && typeof rowClass === 'function' ? rowClass(row) : '',
        ]"
        @click="!isFullWidth(row) && isClickable(row) && $emit('row-click', row)">
        <template v-if="isFullWidth(row)">
          <slot name="full-row" :row="row" />
        </template>
        <template v-else>
          <div>
            <slot name="cell-icon" :row="row" />
            <slot name="cell-name" :row="row" />
            <slot name="cell-version" :row="row" />
            <slot name="cell-softwareVersion" :row="row" />
            <slot name="cell-kind" :row="row" />
            <slot name="cell-status" :row="row" />
            <slot name="cell-bouncer" :row="row" />
            <slot name="cell-server" :row="row" />
            <slot name="cell-registry" :row="row" />
            <slot name="cell-uptime" :row="row" />
            <slot name="cell-ports" :row="row" />
            <div class="links-cell-stub"><slot name="cell-links" :row="row" /></div>
            <slot name="actions" :row="row" />
          </div>
        </template>
      </div>
    </div>
  `,
});

type DisplayContainer = Container & { _pending?: true };

type FixtureOperation = { id: string; status: string; phase: string; updatedAt: string };

// The mocked context's status predicates read these fixtures by container id,
// standing in for the operations store selector the real context uses.
const fixtureOperations = new Map<string, FixtureOperation>();

function makeContainer(
  allOverrides: Partial<Container> & { _pending?: true; updateOperation?: FixtureOperation } = {},
): DisplayContainer {
  const { updateOperation, ...overrides } = allOverrides;
  if (updateOperation) {
    fixtureOperations.set(overrides.id ?? 'c-1', updateOperation);
  }
  return {
    id: overrides.id ?? 'c-1',
    identityKey: overrides.identityKey ?? overrides.id ?? 'c-1',
    name: overrides.name ?? 'alpha',
    image: overrides.image ?? 'nginx',
    icon: overrides.icon ?? 'docker',
    currentTag: overrides.currentTag ?? '1.0.0',
    newTag: overrides.newTag ?? null,
    status: overrides.status ?? 'running',
    registry: overrides.registry ?? 'dockerhub',
    registryName: overrides.registryName ?? '',
    registryUrl: overrides.registryUrl ?? '',
    updateKind: overrides.updateKind ?? null,
    updateMaturityTooltip: overrides.updateMaturityTooltip,
    noUpdateReason: overrides.noUpdateReason,
    bouncer: overrides.bouncer ?? 'safe',
    registryError: overrides.registryError,
    server: overrides.server ?? 'local-main',
    isDigestPinned:
      overrides.isDigestPinned ?? overrides.currentTag?.startsWith('sha256:') ?? false,
    details: overrides.details ?? { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

function makeContext(overrides: Record<string, unknown> = {}) {
  const filteredContainers = ref<Container[]>([]);
  const renderGroups = ref<any[]>([]);
  const groupByStack = ref(false);
  const groupByDependency = ref(false);
  const collapsedGroups = ref(new Set<string>());
  const groupUpdateInProgress = ref(new Set<string>());
  const groupUpdateQueue = ref(new Set<string>());
  const containerActionsEnabled = ref(true);
  const actionInProgress = ref(new Map<string, 'update' | 'scan' | 'lifecycle' | 'delete'>());
  const containerViewMode = ref<'table' | 'cards'>('table');
  const containerCardReflowForced = ref(false);
  const tableColumns = ref([
    { key: 'icon', label: '', align: 'text-center' },
    { key: 'name', label: 'Container', align: 'text-left' },
  ]);
  const hiddenColumnKeys = ref<string[]>([]);
  const containerSortKey = ref('name');
  const containerSortAsc = ref(true);
  const selectedContainer = ref<Container | null>(null);
  const activeDetailTab = ref('overview');
  const isCompact = ref(false);
  const tableActionStyle = ref<'icons' | 'buttons'>('icons');
  const openActionsMenu = ref<string | null>(null);
  const displayContainers = ref<Container[]>([]);
  const actionsMenuStyle = ref<Record<string, string>>({
    position: 'fixed',
    top: '10px',
    right: '10px',
  });
  const activeFilterCount = ref(0);
  const filterSearch = ref('');

  const policyMap: Record<
    string,
    { snoozed: boolean; skipped: boolean; maturityBlocked: boolean; liftableAt?: string }
  > = {
    alpha: { snoozed: false, skipped: false, maturityBlocked: false },
    beta: { snoozed: true, skipped: false, maturityBlocked: false },
    gamma: { snoozed: false, skipped: true, maturityBlocked: false },
    delta: { snoozed: true, skipped: true, maturityBlocked: false },
    epsilon: { snoozed: false, skipped: false, maturityBlocked: true },
    zeta: {
      snoozed: false,
      skipped: false,
      maturityBlocked: true,
      liftableAt: new Date(Date.now() + 3 * 60 * 60_000 + 30_000).toISOString(),
    },
  };
  const resolvePolicyName = (target: string | { name?: string }) =>
    typeof target === 'string' ? target : (target.name ?? '');

  const spies = {
    toggleGroupCollapse: vi.fn((key: string) => {
      const next = new Set(collapsedGroups.value);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      collapsedGroups.value = next;
    }),
    updateAllInGroup: vi.fn(),
    selectContainer: vi.fn((container: Container) => {
      selectedContainer.value = container;
    }),
    toggleActionsMenu: vi.fn((key: string) => {
      openActionsMenu.value = key;
    }),
    confirmUpdate: vi.fn(),
    confirmStop: vi.fn(),
    startContainer: vi.fn(),
    confirmRestart: vi.fn(),
    recheckContainer: vi.fn(),
    scanContainer: vi.fn(),
    confirmForceUpdate: vi.fn(),
    confirmDependencyGroupUpdate: vi.fn(),
    skipUpdate: vi.fn(),
    closeActionsMenu: vi.fn(() => {
      openActionsMenu.value = null;
    }),
    confirmDelete: vi.fn(),
    openContainerGroupDialog: vi.fn(),
    clearFilters: vi.fn(),
  };

  const context = {
    filteredContainers,
    renderGroups,
    groupByStack,
    groupByDependency,
    containerViewMode,
    containerCardReflowForced,
    toggleGroupCollapse: spies.toggleGroupCollapse,
    collapsedGroups,
    groupUpdateInProgress,
    groupUpdateQueue,
    containerActionsEnabled,
    containerActionsDisabledReason: ref('Actions disabled by server configuration'),
    actionInProgress,
    isContainerUpdateInProgress: (target: { id?: string; name?: string; _pending?: true }) =>
      Boolean(target._pending) ||
      fixtureOperations.get(target.id ?? '')?.status === 'in-progress' ||
      actionInProgress.value.get(target.id ?? target.name ?? '') === 'update',
    isContainerUpdateQueued: (target: { id?: string; name?: string }) =>
      fixtureOperations.get(target.id ?? '')?.status === 'queued' ||
      groupUpdateQueue.value.has(target.id ?? ''),
    isContainerScanInProgress: (target: { id?: string; name?: string }) =>
      actionInProgress.value.get(target.id ?? target.name ?? '') === 'scan',
    isContainerRowLocked: (target: { id?: string; name?: string; _pending?: true }) =>
      Boolean(target._pending) ||
      fixtureOperations.get(target.id ?? '')?.status === 'in-progress' ||
      actionInProgress.value.get(target.id ?? target.name ?? '') === 'update' ||
      fixtureOperations.get(target.id ?? '')?.status === 'queued' ||
      groupUpdateQueue.value.has(target.id ?? ''),
    getContainerUpdateSequenceLabel: () => null,
    updateAllInGroup: spies.updateAllInGroup,
    tt: (label: string) => ({ value: label, showDelay: 400 }),
    tableColumns,
    hiddenColumnKeys,
    containerSortKey,
    containerSortAsc,
    selectedContainer,
    activeDetailTab,
    isCompact,
    selectContainer: spies.selectContainer,
    tableActionStyle,
    openActionsMenu,
    toggleActionsMenu: spies.toggleActionsMenu,
    confirmUpdate: spies.confirmUpdate,
    confirmStop: spies.confirmStop,
    startContainer: spies.startContainer,
    confirmRestart: spies.confirmRestart,
    recheckContainer: spies.recheckContainer,
    scanContainer: spies.scanContainer,
    confirmForceUpdate: spies.confirmForceUpdate,
    confirmDependencyGroupUpdate: spies.confirmDependencyGroupUpdate,
    skipUpdate: spies.skipUpdate,
    closeActionsMenu: spies.closeActionsMenu,
    confirmDelete: spies.confirmDelete,
    openContainerGroupDialog: spies.openContainerGroupDialog,
    displayContainers,
    actionsMenuStyle,
    updateKindColor: () => ({ bg: '#0b5', text: '#052' }),
    maturityColor: () => ({ bg: '#aef', text: '#056' }),
    hasRegistryError: (c: Container) =>
      typeof c.registryError === 'string' && c.registryError.trim().length > 0,
    registryErrorTooltip: (c: Container) =>
      c.registryError ? `Registry error: ${c.registryError}` : 'Registry error',
    containerPolicyTooltip: (
      target: string | { name?: string },
      kind: 'snoozed' | 'skipped' | 'maturity',
    ) => `${resolvePolicyName(target)}-${kind}-tooltip`,
    getContainerListPolicyState: (target: string | { name?: string }) =>
      policyMap[resolvePolicyName(target)] ?? {
        snoozed: false,
        skipped: false,
        maturityBlocked: false,
      },
    serverBadgeColor: () => ({ bg: '#ddd', text: '#111' }),
    parseServer: (server: string) =>
      server.includes('local') ? { name: 'Local', env: 'dev' } : { name: server, env: null },
    registryColorBg: () => '#ddd',
    registryColorText: () => '#222',
    registryLabel: (registry: string, _registryUrl?: string, registryName?: string) =>
      registryName && registryName.trim().length > 0 && registryName.toLowerCase() !== 'custom'
        ? registryName.trim()
        : registry,
    activeFilterCount,
    filterSearch,
    containers: ref<Container[]>([]),
    clearFilters: spies.clearFilters,
  } as any;

  Object.assign(context, overrides);

  return {
    context,
    refs: {
      filteredContainers,
      renderGroups,
      groupByStack,
      groupByDependency,
      groupUpdateInProgress,
      groupUpdateQueue,
      containerViewMode,
      containerCardReflowForced,
      tableActionStyle,
      openActionsMenu,
      displayContainers,
      activeFilterCount,
      filterSearch,
      containerActionsEnabled,
      actionInProgress,
      selectedContainer,
      activeDetailTab,
      isCompact,
    },
    spies,
  };
}

function iconButtons(wrapper: any, icon: string) {
  return wrapper
    .findAll('button')
    .filter((button: any) => button.find(`[data-icon="${icon}"]`).exists());
}

function rowByName(wrapper: any, name: string) {
  const row = wrapper
    .findAll('.table-row-stub')
    .find((candidate: any) => candidate.text().includes(name));
  expect(row).toBeDefined();
  return row!;
}

let activeWrapper: ReturnType<typeof mountWithPlugins> | null = null;
let restoreClientWidthMock: (() => void) | null = null;

function mockElementClientWidth(width: number) {
  if (!restoreClientWidthMock) {
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientWidth',
    );
    restoreClientWidthMock = () => {
      if (originalDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalDescriptor);
      } else {
        delete (HTMLElement.prototype as any).clientWidth;
      }
      restoreClientWidthMock = null;
    };
  }
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return width;
    },
  });
}

function mountSubject() {
  const wrapper = mountWithPlugins(ContainersGroupedViews, {
    global: {
      stubs: {
        DataTable: DataTableStub,
        EmptyState: {
          props: ['showClear'],
          template:
            '<div class="empty-state-stub"><button v-if="showClear" class="empty-clear" @click="$emit(\'clear\')">clear</button></div>',
        },
        Teleport: true,
      },
    },
  });
  activeWrapper = wrapper as any;
  return wrapper;
}

function mountSubjectWithRealDataTable(width = 800) {
  mockElementClientWidth(width);
  const wrapper = mountWithPlugins(ContainersGroupedViews, {
    global: {
      components: { CopyableTag, DataTable },
      stubs: {
        EmptyState: {
          props: ['showClear'],
          template:
            '<div class="empty-state-stub"><button v-if="showClear" class="empty-clear" @click="$emit(\'clear\')">clear</button></div>',
        },
        Teleport: true,
      },
    },
  });
  activeWrapper = wrapper as any;
  return wrapper;
}

async function mountCardsWithContainers(containers: Container[], width = 800) {
  const { context, refs, spies } = makeContext();
  refs.containerViewMode.value = 'cards';
  refs.filteredContainers.value = containers;
  refs.displayContainers.value = containers;
  refs.renderGroups.value = [
    {
      key: '__flat__',
      name: null,
      containers,
      containerCount: containers.length,
      updatesAvailable: containers.filter((container) => Boolean(container.newTag)).length,
      updatableCount: containers.filter((container) => Boolean(container.newTag)).length,
    },
  ];
  mocked.context = context;
  const wrapper = mountSubjectWithRealDataTable(width);
  await nextTick();
  return { wrapper, context, refs, spies };
}

function cardByName(wrapper: any, name: string) {
  const card = wrapper
    .findAll('[data-test="dd-card"]')
    .find((candidate: any) => candidate.text().includes(name));
  expect(card).toBeDefined();
  return card!;
}

function cardIconButton(card: any, icon: string) {
  const matches = card
    .findAll('button, a')
    .filter((candidate: any) => candidate.find(`[data-icon="${icon}"]`).exists());
  const button =
    matches.find((candidate: any) => candidate.classes().includes('min-w-8')) ?? matches[0];
  expect(button).toBeDefined();
  return button!;
}

function shortDigest(digest: string) {
  return `${digest.slice(0, 'sha256:'.length + 12)}…`;
}

const pinia = createPinia();

describe('ContainersGroupedViews', () => {
  it.each(['table', 'cards'] as const)(
    'localizes ticking uptime in %s without changing rows or actions',
    async (mode) => {
      const originalLocale = i18n.global.locale.value;
      const { visibleColumns } = useColumnVisibility();
      const originalColumns = visibleColumns.value;
      visibleColumns.value = new Set([...originalColumns, 'uptime']);
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-16T17:00:00Z'));
      i18n.global.locale.value = 'en';
      const startedAt = new Date(Date.now() - 59_000).toISOString();
      const container = makeContainer({
        id: 'uptime-locale',
        name: 'alpha',
        status: 'running',
        details: { ports: [], volumes: [], env: [], labels: [], startedAt },
      });
      const { context, refs, spies } = makeContext();
      refs.containerViewMode.value = mode;
      refs.filteredContainers.value = [container];
      refs.displayContainers.value = [container];
      refs.renderGroups.value = [
        {
          key: '__flat__',
          name: null,
          containers: [container],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;
      const wrapper = mode === 'cards' ? mountSubjectWithRealDataTable() : mountSubject();
      try {
        await nextTick();
        const row = mode === 'cards' ? cardByName(wrapper, 'alpha') : rowByName(wrapper, 'alpha');
        const value =
          mode === 'cards'
            ? row.get('[data-test="container-card-uptime"]')
            : row.find('.font-mono.dd-text-secondary');
        expect(value.text()).toBe('Up 59s');
        const rows = refs.displayContainers.value;
        const selected = refs.selectedContainer.value;
        const selectCount = spies.selectContainer.mock.calls.length;
        const selection = useContainerSelection();
        selection.setSelected('uptime-locale', true);
        const selectedIds = selection.selectedIds.value;
        await nextTick();
        const initialTimers = vi.getTimerCount();
        i18n.global.locale.value = 'fr';
        await nextTick();
        expect(value.text()).toBe('Actif depuis 59s');
        expect(vi.getTimerCount()).toBe(initialTimers);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(value.text()).toBe('Actif depuis 1min');
        i18n.global.locale.value = 'ar';
        await nextTick();
        expect(value.text()).toBe('يعمل منذ 1 د');
        expect(value.attributes('title')).toBe(startedAt);
        expect(refs.displayContainers.value).toBe(rows);
        expect(refs.selectedContainer.value).toBe(selected);
        expect(selection.selectedIds.value).toBe(selectedIds);
        expect(selection.isSelected('uptime-locale')).toBe(true);
        expect(spies.selectContainer).toHaveBeenCalledTimes(selectCount);
        expect(spies.confirmUpdate).not.toHaveBeenCalled();
        expect(spies.scanContainer).not.toHaveBeenCalled();
        expect(spies.updateAllInGroup).not.toHaveBeenCalled();
      } finally {
        wrapper.unmount();
        activeWrapper = null;
        visibleColumns.value = originalColumns;
        await nextTick();
        i18n.global.locale.value = originalLocale;
        window.dispatchEvent(new Event('pagehide'));
        const remainingTimers = vi.getTimerCount();
        vi.useRealTimers();
        expect(remainingTimers).toBe(0);
      }
    },
  );

  afterEach(() => {
    if (activeWrapper) {
      try {
        activeWrapper.unmount();
      } catch {
        // Wrapper may have been explicitly unmounted in the test already.
      }
      activeWrapper = null;
    }
    restoreClientWidthMock?.();
  });

  beforeEach(() => {
    setActivePinia(pinia);
    fixtureOperations.clear();
    vi.clearAllMocks();
    useUpdateBatches().batches.value = new Map();
    useToast().toasts.value = [];
    resetDependencyGraphState();
    resetContainerSelectionState();
  });

  it('passes tableColumns and hiddenColumnKeys straight through to DataTable', () => {
    const container = makeContainer({ id: 'c-wiring', name: 'alpha' });
    const { context } = makeContext();
    context.filteredContainers.value = [container];
    context.displayContainers.value = [container];
    context.renderGroups.value = [
      {
        key: 'g',
        name: 'g',
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    context.hiddenColumnKeys.value = ['registry', 'uptime'];
    mocked.context = context;

    const wrapper = mountSubject();
    const dataTable = wrapper.find('.data-table-stub');

    expect(JSON.parse(dataTable.attributes('data-hidden-column-keys')!)).toEqual([
      'registry',
      'uptime',
    ]);
  });

  it('renders every fleet group while stack grouping is off and preserves row selection', async () => {
    const first = makeContainer({ id: 'fleet-first', name: 'alpha' });
    const second = makeContainer({ id: 'fleet-second', name: 'beta', agent: 'edge' });
    const { context } = makeContext();
    context.fleet = { groupBy: ref('agent') };
    context.filteredContainers.value = [first, second];
    context.displayContainers.value = [first, second];
    context.renderGroups.value = [first, second].map((c) => ({
      key: c.id,
      name: c.name,
      containers: [c],
      containerCount: 1,
      updatesAvailable: 0,
      updatableCount: 0,
    }));
    mocked.context = context;
    useContainerSelection().toggle(first.id);
    const wrapper = mountSubject();
    expect(wrapper.findAll('.table-row-stub')).toHaveLength(2);
    expect(wrapper.findAll('.full-row-stub')).toHaveLength(2);
    context.renderGroups.value = [...context.renderGroups.value].reverse();
    await nextTick();
    expect(useContainerSelection().isSelected(first.id)).toBe(true);
    expect(wrapper.findAll('.table-row-stub')).toHaveLength(2);
    wrapper.unmount();
  });

  it('keeps stack update-all controls out of fleet groups', async () => {
    const row = makeContainer({ id: 'fleet-update', name: 'alpha', newTag: '2.0' });
    const { context } = makeContext();
    context.fleet = { groupBy: ref('agent') };
    context.filteredContainers.value = [row];
    context.displayContainers.value = [row];
    context.renderGroups.value = [
      {
        key: 'fleet',
        name: 'edge',
        containers: [row],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;
    const wrapper = mountSubject();
    expect(wrapper.find('[data-test="group-header-update-all-sticky"]').exists()).toBe(false);
    context.fleet.groupBy.value = 'none';
    context.groupByStack.value = true;
    await nextTick();
    expect(wrapper.find('[data-test="group-header-update-all-sticky"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('hoists card sorting when cards are selected or measured card reflow is forced', async () => {
    const container = makeContainer({ id: 'c-hoist', name: 'alpha' });
    const { context, refs } = makeContext();
    refs.filteredContainers.value = [container];
    refs.displayContainers.value = [container];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    const dataTable = wrapper.findComponent(DataTableStub);

    expect(dataTable.props('hoistCardSort')).toBe(false);

    dataTable.vm.$emit('update:card-reflow-forced', true);
    await nextTick();

    expect(refs.containerCardReflowForced.value).toBe(true);
    expect(wrapper.findComponent(DataTableStub).props('hoistCardSort')).toBe(true);

    dataTable.vm.$emit('update:card-reflow-forced', false);
    refs.containerViewMode.value = 'cards';
    await nextTick();

    expect(refs.containerCardReflowForced.value).toBe(false);
    expect(wrapper.findComponent(DataTableStub).props('hoistCardSort')).toBe(true);
  });

  it('renders container cards through DataTable preferCards at wide container widths', async () => {
    const container = makeContainer({ id: 'c-card-path', name: 'alpha', newTag: '1.1.0' });

    const { wrapper } = await mountCardsWithContainers([container], 800);

    expect(wrapper.find('table').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="dd-card"]')).toHaveLength(1);
    expect(cardByName(wrapper, 'alpha').text()).toContain('nginx:1.0.0');
  });

  it('keeps the #356/#370 digest guard in card mode for floating tags and digest-pinned rows', async () => {
    const currentDigest = 'sha256:111111111111aaaaaaaaaaaa';
    const newDigest = 'sha256:222222222222bbbbbbbbbbbb';
    const floatingDigest = makeContainer({
      id: 'c-floating-digest',
      name: 'floating',
      currentTag: 'v8.13.2',
      newTag: null,
      updateKind: 'digest',
      currentDigest,
      newDigest,
      isDigestPinned: false,
    } as Partial<Container>);
    const pinnedDigest = makeContainer({
      id: 'c-pinned-digest',
      name: 'pinned',
      currentTag: currentDigest,
      newTag: null,
      updateKind: 'digest',
      currentDigest,
      newDigest,
      isDigestPinned: true,
    } as Partial<Container>);

    const { wrapper } = await mountCardsWithContainers([floatingDigest, pinnedDigest], 800);
    const floatingCard = cardByName(wrapper, 'floating');
    const pinnedCard = cardByName(wrapper, 'pinned');

    expect(floatingCard.text()).toContain('v8.13.2');
    expect(floatingCard.text()).not.toContain(shortDigest(currentDigest));
    expect(floatingCard.text()).not.toContain(shortDigest(newDigest));
    expect(floatingCard.text()).not.toContain('→');

    const floatingTag = floatingCard
      .findAll('[title]')
      .find((candidate: any) =>
        candidate
          .attributes('title')
          ?.includes(`v8.13.2 — ${shortDigest(currentDigest)} → ${shortDigest(newDigest)}`),
      );
    expect(floatingTag).toBeDefined();
    expect(floatingTag!.text()).toContain('v8.13.2');

    expect(pinnedCard.text()).toContain(shortDigest(currentDigest));
    expect(pinnedCard.text()).toContain(shortDigest(newDigest));
  });

  it('flags a base image update on the card only when baseImageUpdate is set', async () => {
    const flagged = makeContainer({
      id: 'c-base',
      name: 'base-flagged',
      currentTag: '1.0.0',
      newTag: '1.1.0',
      updateKind: 'minor',
      baseImageUpdate: true,
    });
    const plain = makeContainer({
      id: 'c-plain',
      name: 'plain',
      currentTag: '1.0.0',
      newTag: '1.1.0',
      updateKind: 'minor',
    });
    const off = makeContainer({
      id: 'c-off',
      name: 'base-off',
      currentTag: '1.0.0',
      newTag: '1.1.0',
      updateKind: 'minor',
      baseImageUpdate: false,
    });

    const { wrapper } = await mountCardsWithContainers([flagged, plain, off], 800);

    expect(
      cardByName(wrapper, 'base-flagged').find('[data-test="base-image-update-badge"]').exists(),
    ).toBe(true);
    expect(
      cardByName(wrapper, 'plain').find('[data-test="base-image-update-badge"]').exists(),
    ).toBe(false);
    expect(
      cardByName(wrapper, 'base-off').find('[data-test="base-image-update-badge"]').exists(),
    ).toBe(false);
  });

  it('shows the short digest change inline on a digest-only card without a sha256: or arrow glyph in the version line (#1811)', async () => {
    const currentDigest = 'sha256:111111111111aaaaaaaaaaaa';
    const newDigest = 'sha256:222222222222bbbbbbbbbbbb';
    const floatingDigest = makeContainer({
      id: 'c-floating-delta',
      name: 'floating',
      currentTag: 'latest',
      newTag: null,
      updateKind: 'digest',
      currentDigest,
      newDigest,
      isDigestPinned: false,
    } as Partial<Container>);
    const { wrapper } = await mountCardsWithContainers([floatingDigest], 800);
    const card = cardByName(wrapper, 'floating');
    const delta = card.find('[data-test="container-update-digest-delta"]');
    expect(delta.exists()).toBe(true);
    expect(delta.text()).toContain('1111111');
    expect(delta.text()).toContain('2222222');
    expect(delta.attributes('title')).toContain(currentDigest);
    expect(delta.attributes('title')).toContain(newDigest);
    expect(card.text()).not.toContain('sha256:');
    expect(card.text()).not.toContain('→');
  });

  it('renders card update states for new tags, no-update reasons, and up-to-date containers', async () => {
    const available = makeContainer({
      id: 'c-available',
      name: 'available',
      currentTag: '1.0.0',
      newTag: '1.1.0',
      updateKind: 'minor',
      updateMaturityTooltip: 'Detected 2 hours ago',
    });
    const noUpdate = makeContainer({
      id: 'c-no-update',
      name: 'no-update',
      newTag: null,
      updateKind: null,
      noUpdateReason: 'Pinned by policy',
    });
    const current = makeContainer({
      id: 'c-current',
      name: 'current',
      newTag: null,
      updateKind: null,
    });

    const { wrapper } = await mountCardsWithContainers([available, noUpdate, current], 800);

    const availableCard = cardByName(wrapper, 'available');
    expect(availableCard.text()).toContain('1.0.0');
    expect(availableCard.text()).toContain('1.1.0');
    const availableState = availableCard.get('[data-test="container-card-update-state"]');
    expect(availableState.text()).toContain('Minor');
    // Freshness is now a tooltip on the update-kind badge, not a separate NEW/MATURE chip.
    expect(availableState.attributes('title')).toBe('Detected 2 hours ago');

    const noUpdateCard = cardByName(wrapper, 'no-update');
    expect(noUpdateCard.get('[data-test="no-update-reason-badge"]').attributes('aria-label')).toBe(
      'Pinned by policy',
    );

    const currentCard = cardByName(wrapper, 'current');
    expect(currentCard.get('[data-test="container-card-update-state"]').text()).toContain(
      'Current',
    );
  });

  it('renders card overlays and header registry/policy indicators', async () => {
    const updating = makeContainer({
      id: 'c-updating-card',
      name: 'updating',
      newTag: '2.0.0',
      updateKind: 'major',
    });
    const registryError = makeContainer({
      id: 'c-registry-error-card',
      name: 'alpha',
      registryError: '401 unauthorized',
    });
    const snoozed = makeContainer({ id: 'c-snoozed-card', name: 'beta' });
    const skipped = makeContainer({ id: 'c-skipped-card', name: 'gamma' });
    const maturityBlocked = makeContainer({ id: 'c-maturity-card', name: 'epsilon' });

    const { wrapper, refs } = await mountCardsWithContainers(
      [updating, registryError, snoozed, skipped, maturityBlocked],
      800,
    );
    refs.actionInProgress.value = new Map([['c-updating-card', 'update']]);
    await nextTick();

    const updatingCard = cardByName(wrapper, 'updating');
    expect(updatingCard.classes()).toContain('dd-row-updating');
    expect(updatingCard.text()).toContain('Updating');
    expect(updatingCard.find('.dd-spin').exists()).toBe(true);

    expect(cardByName(wrapper, 'alpha').find('[aria-label="Registry error"]').exists()).toBe(true);
    expect(cardByName(wrapper, 'beta').find('[aria-label="Snoozed updates"]').exists()).toBe(true);
    expect(cardByName(wrapper, 'gamma').find('[aria-label="Skipped updates"]').exists()).toBe(true);
    expect(
      cardByName(wrapper, 'epsilon').find('[aria-label="Maturity-blocked updates"]').exists(),
    ).toBe(true);
  });

  it('renders card footer links and 44px action targets, with recheck reachable from the kebab', async () => {
    const linked = makeContainer({
      id: 'c-linked-card',
      name: 'linked',
      currentTag: 'latest',
      newTag: '1.2.0',
      updateKind: 'minor',
      suggestedTag: '1.2.0',
      releaseLink: 'https://example.test/releases/1.2.0',
      sourceRepo: 'github.com/example/project',
    });

    const { wrapper, spies } = await mountCardsWithContainers([linked], 800);
    const card = cardByName(wrapper, 'linked');

    expect(card.find('[data-test="suggested-tag-badge"]').exists()).toBe(true);
    expect(card.findAll('[data-test="release-link"]').length).toBeGreaterThan(0);
    expect(card.find('[data-test="project-link"]').exists()).toBe(true);

    for (const icon of ['file-text', 'github', 'cloud-download', 'more']) {
      const action = cardIconButton(card, icon);
      expect(action.classes()).toEqual(expect.arrayContaining(['w-11', 'h-11']));
    }

    await cardIconButton(card, 'more').trigger('click');
    await nextTick();

    expect(spies.toggleActionsMenu).toHaveBeenCalledWith('c-linked-card', expect.any(MouseEvent));

    const recheck = wrapper
      .findAll('button')
      .find((button) => button.text().trim() === 'Recheck for updates');
    expect(recheck).toBeDefined();
    await recheck!.trigger('click');
    expect(spies.recheckContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-linked-card' }),
    );
  });

  it('opens the manual group editor from the card More menu', async () => {
    const container = makeContainer({ id: 'c-groupable', name: 'groupable' });
    const { wrapper, spies } = await mountCardsWithContainers([container], 800);
    const card = cardByName(wrapper, 'groupable');

    await cardIconButton(card, 'more').trigger('click');
    await nextTick();

    const setGroup = wrapper
      .findAll('button')
      .find((button) => button.text().trim() === 'Set group');
    expect(setGroup).toBeDefined();
    await setGroup!.trigger('click');

    expect(spies.openContainerGroupDialog).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-groupable' }),
    );
    expect(spies.closeActionsMenu).toHaveBeenCalled();
  });

  it('uses the same ordered 44px quick-link group in cards without selecting the card (#295)', async () => {
    const linked = makeContainer({
      id: 'c-card-quick-links',
      name: 'quick-links',
      sourceRepo: 'github.com/example/quick-links',
      releaseLink: 'https://example.test/releases/2.0.0',
      registry: 'custom',
      registryName: 'registry.example.com',
      registryUrl: 'https://registry.example.com/v2',
    });

    const { wrapper, spies } = await mountCardsWithContainers([linked], 800);
    const card = cardByName(wrapper, 'quick-links');
    const group = card.get('[data-test="container-quick-links"]');
    expectContainerQuickLinks(group, 'registry.example.com');

    const lifecycleAction = cardIconButton(card, 'more');
    const resourceRow = group.element.parentElement;
    const lifecycleRow = lifecycleAction.element.parentElement;
    expect(resourceRow).not.toBe(lifecycleRow);
    expect(resourceRow?.classList.contains('flex-wrap')).toBe(true);
    expect(resourceRow?.classList.contains('w-full')).toBe(true);

    const rowSelectionsBeforeLinkClicks = spies.selectContainer.mock.calls.length;
    for (const action of group.findAll(QUICK_LINK_SELECTOR)) {
      action.element.addEventListener('click', (event) => event.preventDefault(), { once: true });
      await action.trigger('click');
    }
    expect(spies.selectContainer).toHaveBeenCalledTimes(rowSelectionsBeforeLinkClicks);
  });

  it('keeps registry in the card subtitle, moves update state to the header, and leaves release/project links in the footer', async () => {
    const linked = makeContainer({
      id: 'c-card-body-layout',
      name: 'linked',
      currentTag: 'latest',
      newTag: '1.2.0',
      updateKind: 'minor',
      registry: 'custom',
      registryName: 'Private Registry',
      releaseLink: 'https://example.test/releases/1.2.0',
      sourceRepo: 'github.com/example/project',
      suggestedTag: '1.2.0',
    });

    const { wrapper } = await mountCardsWithContainers([linked], 800);
    const card = cardByName(wrapper, 'linked');
    const header = card.get('.px-4.pt-4.pb-2');
    const body = card.get('.px-4.py-3.min-w-0');
    const footer = card.get('.mt-auto');

    expect(header.get('[data-test="container-card-registry-text"]').text()).toBe(
      'Private Registry',
    );
    expect(header.get('[data-test="container-card-update-state"]').text()).toContain('Minor');
    expect(body.text()).toContain('latest');
    expect(body.text()).toContain('→');
    expect(body.text()).toContain('1.2.0');
    expect(body.text()).not.toContain('Current');
    expect(body.text()).not.toContain('Latest');
    expect(body.find('[data-test="suggested-tag-badge"]').exists()).toBe(true);
    expect(body.find('[data-test="release-link"]').exists()).toBe(false);
    expect(body.find('[data-test="project-link"]').exists()).toBe(false);
    expect(footer.find('[data-test="release-link"]').exists()).toBe(true);
    expect(footer.find('[data-test="project-link"]').exists()).toBe(true);
  });

  it('suppresses the header update-state badge when the registry is in error', async () => {
    const registryError = makeContainer({
      id: 'c-card-registry-error',
      name: 'registry-error',
      registryError: '401 unauthorized',
    });

    const { wrapper } = await mountCardsWithContainers([registryError], 800);
    const card = cardByName(wrapper, 'registry-error');
    const header = card.get('.px-4.pt-4.pb-2');

    expect(header.find('[data-test="container-card-update-state"]').exists()).toBe(false);
    expect(header.find('[aria-label="Registry error"]').exists()).toBe(true);
  });

  it('renders grouped card headers as full-width rows spanning the card grid', async () => {
    const alpha = makeContainer({ id: 'c-group-card-a', name: 'alpha', newTag: '2.0.0' });
    const beta = makeContainer({ id: 'c-group-card-b', name: 'beta', newTag: '1.1.0' });
    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.containerViewMode.value = 'cards';
    refs.filteredContainers.value = [alpha, beta];
    refs.displayContainers.value = [alpha, beta];
    refs.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [alpha],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
      {
        key: 'stack-b',
        name: 'stack-b',
        containers: [beta],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubjectWithRealDataTable(800);
    await nextTick();

    const listItems = wrapper.findAll('ul[role="list"] > li');
    expect(listItems[0].attributes('style')).toContain('grid-column: 1 / -1');
    expect(listItems[0].text()).toContain('stack-a');
    expect(listItems[2].attributes('style')).toContain('grid-column: 1 / -1');
    expect(listItems[2].text()).toContain('stack-b');
    expect(wrapper.findAll('[data-test="dd-card"]')).toHaveLength(2);
  });

  it('covers grouped table interactions in icon action mode', async () => {
    const blocked = makeContainer({
      id: 'c-blocked',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'blocked',
      status: 'running',
      registryError: '401 unauthorized',
      server: 'remote-east',
    });
    const updatable = makeContainer({
      id: 'c-updatable',
      name: 'beta',
      newTag: '1.2.0',
      updateKind: 'minor',
      bouncer: 'safe',
      status: 'running',
      noUpdateReason: undefined,
      server: 'local-main',
    });
    const runningNoUpdate = makeContainer({
      id: 'c-running',
      name: 'gamma',
      newTag: null,
      updateKind: 'patch',
      bouncer: 'unsafe',
      status: 'running',
      noUpdateReason: 'Pinned tag',
      server: 'remote-west',
    });
    const stoppedNoUpdate = makeContainer({
      id: 'c-stopped',
      name: 'delta',
      newTag: null,
      updateKind: 'digest',
      bouncer: 'safe',
      status: 'stopped',
      server: 'local-backup',
    });
    const { context, spies } = makeContext();
    const containers = [blocked, updatable, runningNoUpdate, stoppedNoUpdate];
    context.groupByStack.value = true;
    context.tableActionStyle.value = 'icons';
    context.filteredContainers.value = containers;
    context.displayContainers.value = containers;
    context.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers,
        containerCount: containers.length,
        updatesAvailable: 2,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const groupHeader = wrapper.get('[role="button"]');
    await groupHeader.trigger('keydown.enter');
    await groupHeader.trigger('click');

    const updateAllButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Update all'));
    expect(updateAllButton).toBeDefined();
    await updateAllButton!.trigger('click');

    await rowByName(wrapper, 'alpha').find('button').trigger('click');
    await rowByName(wrapper, 'beta')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="cloud-download"]').exists())!
      .trigger('click');
    await rowByName(wrapper, 'gamma')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="stop"]').exists())!
      .trigger('click');
    await rowByName(wrapper, 'delta')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="play"]').exists())!
      .trigger('click');
    await rowByName(wrapper, 'alpha')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="more"]').exists())!
      .trigger('click');

    expect(spies.toggleGroupCollapse).toHaveBeenCalledWith('stack-a');
    expect(spies.updateAllInGroup).toHaveBeenCalled();
    expect(spies.confirmUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-updatable', name: 'beta' }),
    );
    expect(spies.confirmStop).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-running', name: 'gamma' }),
    );
    expect(spies.startContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-stopped', name: 'delta' }),
    );
    expect(spies.toggleActionsMenu).toHaveBeenCalled();
    expect(spies.selectContainer).toHaveBeenCalled();
    expect(context.containerSortKey.value).toBe('status');
    expect(context.containerSortAsc.value).toBe(false);
  });

  it('covers button-style table actions and split buttons', async () => {
    const blockedNewTag = makeContainer({
      id: 'c-b1',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'blocked',
      status: 'running',
    });
    const safeNewTag = makeContainer({
      id: 'c-s1',
      name: 'beta',
      newTag: '1.1.0',
      updateKind: 'minor',
      bouncer: 'safe',
      status: 'running',
    });
    const runningNoTag = makeContainer({
      id: 'c-r1',
      name: 'gamma',
      newTag: null,
      status: 'running',
      bouncer: 'unsafe',
    });
    const stoppedNoTag = makeContainer({
      id: 'c-t1',
      name: 'delta',
      newTag: null,
      status: 'stopped',
      bouncer: 'safe',
    });

    const { context, spies } = makeContext();
    const containers = [blockedNewTag, safeNewTag, runningNoTag, stoppedNoTag];
    context.groupByStack.value = true;
    context.tableActionStyle.value = 'buttons';
    context.filteredContainers.value = containers;
    context.displayContainers.value = containers;
    context.renderGroups.value = [
      {
        key: 'stack-b',
        name: 'stack-b',
        containers,
        containerCount: containers.length,
        updatesAvailable: 2,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const chevronButtons = iconButtons(wrapper, 'chevron-down');
    expect(chevronButtons.length).toBeGreaterThanOrEqual(2);
    await chevronButtons[0].trigger('click');
    await chevronButtons[1].trigger('click');

    await rowByName(wrapper, 'beta')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="cloud-download"]').exists())!
      .trigger('click');
    await rowByName(wrapper, 'gamma')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="stop"]').exists())!
      .trigger('click');
    await rowByName(wrapper, 'delta')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="play"]').exists())!
      .trigger('click');
    await rowByName(wrapper, 'delta')
      .findAll('button')
      .find((button: any) => button.find('[data-icon="restart"]').exists())!
      .trigger('click');

    expect(spies.toggleActionsMenu).toHaveBeenCalled();
    expect(spies.confirmUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-s1', name: 'beta' }),
    );
    expect(spies.confirmStop).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-r1', name: 'gamma' }),
    );
    expect(spies.startContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-t1', name: 'delta' }),
    );
    expect(spies.confirmRestart).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-t1', name: 'delta' }),
    );
  });

  it('caps long server and registry labels in grouped table and card headers', async () => {
    const longServer = 'server-name-that-should-not-expand-the-table-or-card';
    const longRegistry = 'registry-name-that-should-not-expand-the-table-or-card';
    const container = makeContainer({
      id: 'c-long',
      name: 'omega',
      server: longServer,
      registry: 'custom',
      registryName: longRegistry,
    });

    const { context } = makeContext();
    context.groupByStack.value = true;
    context.filteredContainers.value = [container];
    context.displayContainers.value = [container];
    context.renderGroups.value = [
      {
        key: 'stack-long',
        name: 'stack-long',
        containers: [container],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const tableServer = wrapper
      .findAll('span')
      .find(
        (candidate) =>
          candidate.text().trim() === longServer && candidate.classes().includes('max-w-[140px]'),
      );
    expect(tableServer).toBeDefined();
    expect(tableServer?.classes()).toContain('truncate');

    const tableRegistry = wrapper
      .findAll('span')
      .find(
        (candidate) =>
          candidate.text().trim() === longRegistry && candidate.classes().includes('max-w-[140px]'),
      );
    expect(tableRegistry).toBeDefined();
    expect(tableRegistry?.classes()).toContain('truncate');
  });

  it('renders normal table metadata quietly and uses concise update labels', async () => {
    const current = makeContainer({
      id: 'c-quiet-current',
      name: 'alpha',
      newTag: null,
      updateKind: null,
      status: 'running',
      server: 'local-main',
      registry: 'dockerhub',
    });
    const minor = makeContainer({
      id: 'c-quiet-minor',
      name: 'beta',
      currentTag: '1.0.0',
      newTag: '1.1.0',
      updateKind: 'minor',
      status: 'running',
      server: 'local-main',
      registry: 'dockerhub',
    });

    const { context, refs } = makeContext();
    const containers = [current, minor];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const currentRow = rowByName(wrapper, 'alpha');
    expect(currentRow.get('[data-test="container-update-state"]').text()).toContain('Current');
    expect(currentRow.get('[data-test="container-runtime-status"]').text()).toContain('running');
    expect(currentRow.get('[data-test="container-server-text"]').text()).toBe('Local');
    expect(currentRow.get('[data-test="container-registry-text"]').text()).toBe('dockerhub');
    expect(currentRow.find('[data-test="container-runtime-status"] .badge').exists()).toBe(false);
    expect(currentRow.find('[data-test="container-server-text"] .badge').exists()).toBe(false);
    expect(currentRow.find('[data-test="container-registry-text"] .badge').exists()).toBe(false);
    // No suggestedTag on either fixture — no suggested-tag badge should render (#473).
    expect(
      currentRow
        .find('[data-test="container-update-state"] [data-test="suggested-tag-badge"]')
        .exists(),
    ).toBe(false);

    const minorUpdateState = rowByName(wrapper, 'beta').get('[data-test="container-update-state"]');
    expect(minorUpdateState.text()).toContain('Minor');
    expect(minorUpdateState.text()).not.toContain('Minor update');
    expect(minorUpdateState.find('[data-test="suggested-tag-badge"]').exists()).toBe(false);
  });

  it('renders the labeled suggested-tag badge for a latest-pinned container with a suggestion (#473)', async () => {
    const suggested = makeContainer({
      id: 'c-suggested',
      name: 'alpha',
      currentTag: 'latest',
      newTag: null,
      updateKind: null,
      status: 'running',
      server: 'local-main',
      registry: 'dockerhub',
      suggestedTag: 'v1.3.0',
    });

    const { context, refs } = makeContext();
    const containers = [suggested];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const updateState = rowByName(wrapper, 'alpha').get('[data-test="container-update-state"]');
    const badge = updateState.get('[data-test="suggested-tag-badge"]');
    expect(badge.text()).toBe('Suggested');
    // The raw tag value must only surface via the badge's tooltip binding, never as
    // bare unlabeled text alongside the Digest/NEW badges.
    expect(updateState.text()).not.toContain('v1.3.0');
  });

  it('shows the informational version kind for an insight-only pinned container (#498)', async () => {
    const pinned = makeContainer({
      id: 'c-insight',
      name: 'alpha',
      currentTag: 'v1.13.3',
      newTag: null,
      updateKind: null,
      status: 'running',
      server: 'local-main',
      registry: 'dockerhub',
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
    });

    const { context, refs } = makeContext();
    const containers = [pinned];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const row = rowByName(wrapper, 'alpha');
    const updateState = row.get('[data-test="container-update-state"]');
    // Freshness and actionability are separate: the row must say that a newer
    // minor version exists while the absence of an Update action keeps the pin
    // non-actionable.
    expect(updateState.text()).toContain('Minor');
    expect(updateState.text()).not.toContain('Current');
    expect(updateState.text()).not.toContain('Pinned');
    expect(updateState.find('[data-test="update-insight-badge"]').exists()).toBe(false);
    expect(updateState.find('[data-test="update-insight-kind-badge"]').exists()).toBe(false);
    const pill = updateState.get('.font-semibold');
    expect(pill.attributes('title')).toBe(
      "Newer version available: v1.46.1. This tag is pinned, so drydock won't update it automatically.",
    );
    expect(pill.attributes('style')).toContain('var(--dd-info-text)');
    expect(updateState.text()).not.toContain('v1.46.1');
    expect(row.text()).toContain('v1.46.1');
  });

  it('shows the informational version kind for an insight-only pinned card (#498)', async () => {
    const pinned = makeContainer({
      id: 'c-insight-card',
      name: 'alpha',
      currentTag: 'v1.13.3',
      newTag: null,
      updateKind: null,
      status: 'running',
      server: 'local-main',
      registry: 'dockerhub',
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
    });

    const { wrapper } = await mountCardsWithContainers([pinned], 800);
    const card = cardByName(wrapper, 'alpha');

    expect(card.find('[data-test="update-insight-badge"]').exists()).toBe(false);
    expect(card.find('[data-test="update-insight-kind-badge"]').exists()).toBe(false);
    expect(card.text()).toContain('v1.13.3');
    expect(card.text()).toContain('v1.46.1');
    const stateBadge = card.get('[data-test="container-card-update-state"]');
    expect(stateBadge.text()).toContain('Minor');
    expect(stateBadge.text()).not.toContain('Current');
    expect(stateBadge.text()).not.toContain('Pinned');
    expect(stateBadge.attributes('title')).toBe(
      "Newer version available: v1.46.1. This tag is pinned, so drydock won't update it automatically.",
    );
    expect(stateBadge.attributes('style')).toContain('var(--dd-info-text)');
  });

  it('keeps the stacked pinned-tag insight visible beside an actionable digest update (#498)', async () => {
    const digestAndInsight = makeContainer({
      id: 'c-digest-and-insight',
      name: 'alpha',
      currentTag: 'v2.7.5-openvino',
      newTag: null,
      updateKind: 'digest',
      currentDigest: `sha256:${'a'.repeat(64)}`,
      newDigest: `sha256:${'b'.repeat(64)}`,
      isDigestPinned: false,
      status: 'running',
      server: 'local-main',
      registry: 'ghcr',
      updateInsight: { tag: 'v3.0.2-openvino', kind: 'major' },
    });

    const { context, refs } = makeContext();
    refs.filteredContainers.value = [digestAndInsight];
    refs.displayContainers.value = [digestAndInsight];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [digestAndInsight],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const tableWrapper = mountSubject();
    const row = rowByName(tableWrapper, 'alpha');
    expect(row.text()).toContain('v2.7.5-openvino');
    expect(row.text()).toContain('v3.0.2-openvino');
    // An actionable updateKind takes priority in the pill; the insight jump stays
    // visible only in the version cell, with no separate insight-kind badge (#498).
    expect(row.get('[data-test="container-update-state"]').text()).toContain('Image update');
    expect(row.find('[data-test="update-insight-kind-badge"]').exists()).toBe(false);

    const { wrapper: cardWrapper } = await mountCardsWithContainers([digestAndInsight], 800);
    const card = cardByName(cardWrapper, 'alpha');
    expect(card.text()).toContain('v2.7.5-openvino');
    expect(card.text()).toContain('v3.0.2-openvino');
    expect(card.get('[data-test="container-card-update-state"]').text()).toContain('Image update');
    expect(card.find('[data-test="update-insight-kind-badge"]').exists()).toBe(false);
  });

  it('keeps the actionable no-update reason alongside the informational insight state in card mode (#498)', async () => {
    const remedy =
      'Remove the digest-watch override (dd.watch.digest=false label or imgset watch.digest=false) to detect same-tag rebuilds, or set dd.tag.family=loose or add a dd.tag.include filter to allow semver version climbing.';
    const pinnedDigestOff = makeContainer({
      id: 'c-insight-plus-reason-card',
      name: 'alpha',
      currentTag: 'v1.13.3',
      newTag: null,
      updateKind: null,
      status: 'running',
      server: 'local-main',
      registry: 'dockerhub',
      noUpdateReason: `Pinned tag "v1.13.3": digest watching is disabled for this container, so no actionable update detection is running (a newer same-family tag is still shown for information). ${remedy}`,
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
    });

    const { wrapper } = await mountCardsWithContainers([pinnedDigestOff], 800);
    const card = cardByName(wrapper, 'alpha');

    expect(card.find('[data-test="update-insight-kind-badge"]').exists()).toBe(false);
    const stateBadge = card.get('[data-test="container-card-update-state"]');
    expect(stateBadge.text()).toContain('Minor');
    expect(stateBadge.text()).not.toContain('Current');
    expect(stateBadge.attributes('style')).toContain('var(--dd-info-text)');
    expect(card.text()).toContain('v1.46.1');
    const reasonText = card.get('[data-test="no-update-reason-badge"]').attributes('aria-label');
    expect(reasonText).toContain('no actionable update detection is running');
    expect(reasonText).not.toContain('so no update detection is running');
  });

  it('renders the no-update-reason badge alongside the informational insight state without contradictory copy when digest watching is off (#498)', async () => {
    const remedy =
      'Remove the digest-watch override (dd.watch.digest=false label or imgset watch.digest=false) to detect same-tag rebuilds, or set dd.tag.family=loose or add a dd.tag.include filter to allow semver version climbing.';
    const pinnedDigestOff = makeContainer({
      id: 'c-insight-plus-reason',
      name: 'alpha',
      currentTag: 'v1.13.3',
      newTag: null,
      updateKind: null,
      status: 'running',
      server: 'local-main',
      registry: 'dockerhub',
      noUpdateReason: `Pinned tag "v1.13.3": digest watching is disabled for this container, so no actionable update detection is running (a newer same-family tag is still shown for information). ${remedy}`,
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
    });

    const { context, refs } = makeContext();
    const containers = [pinnedDigestOff];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const row = rowByName(wrapper, 'alpha');

    const updateState = row.get('[data-test="container-update-state"]');
    expect(updateState.text()).toContain('Minor');
    expect(updateState.text()).not.toContain('Current');
    const pill = updateState.get('.font-semibold');
    expect(pill.attributes('style')).toContain('var(--dd-info-text)');
    expect(updateState.find('[data-test="update-insight-kind-badge"]').exists()).toBe(false);
    expect(row.text()).toContain('v1.46.1');

    const reasonBadge = row.get('[data-test="no-update-reason-badge"]');
    const reasonText = reasonBadge.attributes('aria-label');
    // Only ACTIONABLE update detection is off — the insight kind is
    // still real, so the reason copy must not claim no detection at all runs.
    expect(reasonText).toContain('no actionable update detection is running');
    expect(reasonText).not.toContain('so no update detection is running');
  });

  it('flags a base image update in the table version cell only when baseImageUpdate is set', () => {
    const flagged = makeContainer({
      id: 'c-row-base',
      name: 'alpha',
      newTag: '1.1.0',
      updateKind: 'minor',
      baseImageUpdate: true,
    });
    const plain = makeContainer({
      id: 'c-row-plain',
      name: 'beta',
      newTag: '1.1.0',
      updateKind: 'minor',
    });

    const { context, refs } = makeContext();
    const containers = [flagged, plain];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    expect(rowByName(wrapper, 'alpha').find('[data-test="base-image-update-badge"]').exists()).toBe(
      true,
    );
    expect(rowByName(wrapper, 'beta').find('[data-test="base-image-update-badge"]').exists()).toBe(
      false,
    );
  });

  it('labels version-skip policy as Skipped and shows the informational kind for a pinned tag (#498)', () => {
    const skipped = makeContainer({
      id: 'c-skip-label',
      name: 'gamma',
      newTag: null,
      updateKind: null,
    });
    const pinnedInsight = makeContainer({
      id: 'c-pin-label',
      name: 'alpha',
      newTag: null,
      updateKind: null,
      updateInsight: { tag: 'v2.0.0', kind: 'patch' },
    });

    const { context, refs } = makeContext();
    const containers = [skipped, pinnedInsight];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    const skippedState = rowByName(wrapper, 'gamma').get('[data-test="container-update-state"]');
    expect(skippedState.text()).toContain('Skipped');
    expect(skippedState.text()).not.toContain('Patch');

    const pinnedState = rowByName(wrapper, 'alpha').get('[data-test="container-update-state"]');
    expect(pinnedState.text()).toContain('Patch');
    expect(pinnedState.text()).not.toContain('Current');
    expect(pinnedState.text()).not.toContain('Pinned');
    const pinnedLabel = pinnedState.find('.font-semibold');
    expect(pinnedLabel.attributes('style')).toContain('var(--dd-info-text)');
  });

  it('renders the pin glyph for a pinned tag and omits it for an unpinned one in table mode (#display-honesty)', () => {
    const pinned = makeContainer({ id: 'c-pinned', name: 'alpha', tagPinGated: true });
    const unpinned = makeContainer({ id: 'c-unpinned', name: 'beta', tagPinGated: false });

    const { context, refs } = makeContext();
    const containers = [pinned, unpinned];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const pinnedRow = rowByName(wrapper, 'alpha');
    const glyph = pinnedRow.get('[data-test="container-tag-pinned-glyph"]');
    expect(glyph.attributes('aria-label')).toBe('Pinned tag');
    expect(glyph.attributes('title')).toBe(
      "This tag is pinned to an exact version, so drydock won't climb to newer versions automatically. Set dd.tag.family=loose or add a dd.tag.include filter to allow it.",
    );

    const unpinnedRow = rowByName(wrapper, 'beta');
    expect(unpinnedRow.find('[data-test="container-tag-pinned-glyph"]').exists()).toBe(false);
  });

  it('renders the pin glyph for a pinned tag and omits it for an unpinned one in card mode (#display-honesty)', async () => {
    const pinned = makeContainer({ id: 'c-pinned-card', name: 'alpha', tagPinGated: true });
    const unpinned = makeContainer({ id: 'c-unpinned-card', name: 'beta', tagPinGated: false });

    const { wrapper } = await mountCardsWithContainers([pinned, unpinned], 800);

    const pinnedCard = cardByName(wrapper, 'alpha');
    const glyph = pinnedCard.get('[data-test="container-tag-pinned-glyph"]');
    expect(glyph.attributes('aria-label')).toBe('Pinned tag');

    const unpinnedCard = cardByName(wrapper, 'beta');
    expect(unpinnedCard.find('[data-test="container-tag-pinned-glyph"]').exists()).toBe(false);
  });

  it('falls back to the neutral Unknown label for an unrecognized updateKind instead of rendering nothing (#display-honesty)', () => {
    const malformed = makeContainer({
      id: 'c-unknown-kind',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'bogus-kind' as unknown as Container['updateKind'],
    });

    const { context, refs } = makeContext();
    const containers = [malformed];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const row = rowByName(wrapper, 'alpha');
    const updateState = row.get('[data-test="container-update-state"]');
    expect(updateState.text()).toContain('Unknown');
    expect(updateState.text()).not.toContain('bogus-kind');
  });

  it('covers dropdown menu actions across blocked/updateable states', async () => {
    const blockedNoTag = makeContainer({
      id: 'c-m1',
      name: 'alpha',
      newTag: null,
      bouncer: 'blocked',
      status: 'running',
    });
    const blockedWithTag = makeContainer({
      id: 'c-m2',
      name: 'beta',
      newTag: '3.0.0',
      updateKind: 'major',
      bouncer: 'blocked',
      status: 'stopped',
    });

    const { context, refs, spies } = makeContext();
    const containers = [blockedNoTag, blockedWithTag];
    context.tableActionStyle.value = 'icons';
    context.filteredContainers.value = containers;
    context.displayContainers.value = containers;
    context.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 1,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    async function clickMenuAction(target: string, text: string, index = 0) {
      refs.openActionsMenu.value = target;
      await nextTick();
      const matches = wrapper.findAll('button').filter((button) => button.text().trim() === text);
      expect(matches[index]).toBeDefined();
      await matches[index].trigger('click');
    }

    await clickMenuAction('c-m1', 'Stop');
    await clickMenuAction('c-m1', 'Restart');
    await clickMenuAction('c-m1', 'Scan');
    await clickMenuAction('c-m1', 'Force update');
    await clickMenuAction('c-m1', 'Delete');

    await clickMenuAction('c-m2', 'Start');
    await clickMenuAction('c-m2', 'Restart');
    await clickMenuAction('c-m2', 'Scan');
    await clickMenuAction('c-m2', 'Force update');
    await clickMenuAction('c-m2', 'Skip this update');
    await clickMenuAction('c-m2', 'Rollback');
    await clickMenuAction('c-m2', 'Delete');

    expect(spies.closeActionsMenu).toHaveBeenCalled();
    expect(spies.confirmStop).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-m1', name: 'alpha' }),
    );
    expect(spies.startContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-m2', name: 'beta' }),
    );
    expect(spies.confirmRestart).toHaveBeenCalled();
    expect(spies.scanContainer).toHaveBeenCalled();
    expect(spies.confirmForceUpdate).toHaveBeenCalled();
    expect(spies.skipUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-m2', name: 'beta' }),
    );
    expect(spies.selectContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-m2', name: 'beta' }),
    );
    expect(refs.activeDetailTab.value).toBe('actions');
    expect(spies.confirmDelete).toHaveBeenCalled();
  });

  it('does not expose an enabled update action in the dropdown for hard-blocked rows', async () => {
    const hardBlocked = makeContainer({
      id: 'c-hard-menu',
      name: 'hard-menu',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'safe',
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

    const { context, refs, spies } = makeContext();
    context.tableActionStyle.value = 'icons';
    context.filteredContainers.value = [hardBlocked];
    context.displayContainers.value = [hardBlocked];
    context.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [hardBlocked],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    refs.openActionsMenu.value = 'c-hard-menu';
    await nextTick();

    const updateButtons = wrapper
      .findAll('button')
      .filter((button) => button.text().trim() === 'Update');
    expect(updateButtons).toHaveLength(0);

    const blockedButton = wrapper
      .findAll('button')
      .find((button) => button.text().trim() === 'Blocked');
    expect(blockedButton?.attributes('disabled')).toBeDefined();
    await blockedButton?.trigger('click');

    expect(spies.confirmUpdate).not.toHaveBeenCalled();
  });

  it('renders a single teleported actions menu when one container menu is open across groups', async () => {
    const alpha = makeContainer({
      id: 'c-alpha',
      name: 'alpha',
      newTag: '2.0.0',
      bouncer: 'blocked',
      status: 'running',
    });
    const beta = makeContainer({
      id: 'c-beta',
      name: 'beta',
      newTag: null,
      status: 'stopped',
    });

    const { context, refs } = makeContext();
    context.groupByStack.value = true;
    context.tableActionStyle.value = 'buttons';
    context.filteredContainers.value = [alpha, beta];
    context.displayContainers.value = [alpha, beta];
    context.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [alpha],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
      {
        key: 'stack-b',
        name: 'stack-b',
        containers: [beta],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    refs.openActionsMenu.value = 'c-alpha';
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const deleteButtons = wrapper
      .findAll('button')
      .filter((button) => button.text().trim() === 'Delete');
    expect(deleteButtons).toHaveLength(1);
  });

  it('flattens grouped table mode into a single data table with group rows', async () => {
    const alpha = makeContainer({
      id: 'c-alpha',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      status: 'running',
    });
    const beta = makeContainer({
      id: 'c-beta',
      name: 'beta',
      newTag: '1.1.0',
      updateKind: 'minor',
      status: 'stopped',
    });

    const { context } = makeContext();
    context.groupByStack.value = true;
    context.filteredContainers.value = [alpha, beta];
    context.displayContainers.value = [alpha, beta];
    context.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [alpha],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
      {
        key: 'stack-b',
        name: 'stack-b',
        containers: [beta],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    expect(wrapper.findAll('.data-table-stub')).toHaveLength(1);
    expect(wrapper.findAll('.full-row-stub')).toHaveLength(2);
    expect(wrapper.findAll('.table-row-stub')).toHaveLength(2);
    expect(wrapper.text()).toContain('stack-a');
    expect(wrapper.text()).toContain('stack-b');
  });

  it('uses native page scrolling for the containers table, unbounded height', async () => {
    const normalRow = makeContainer({
      id: 'c-alpha',
      name: 'alpha',
      newTag: '1.1.0',
      updateKind: 'minor',
      status: 'running',
    });

    const { context } = makeContext();
    context.groupByStack.value = true;
    context.filteredContainers.value = [normalRow];
    context.displayContainers.value = [normalRow];
    context.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [normalRow],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const dataTable = wrapper.findComponent(DataTableStub);
    expect(dataTable.props('virtualScroll')).toBe(false);
    expect(dataTable.props('virtualMaxHeight')).toBeUndefined();
    expect(dataTable.props('maxHeight')).toBeUndefined();
    expect(dataTable.props('rowHeight')).toBeUndefined();
  });

  it('does not blame filters when the container list failed to load', () => {
    const { context } = makeContext({});
    mocked.context = { ...context, error: ref('Failed to load containers'), containers: ref([]) };

    const wrapper = mountSubject();

    expect(wrapper.find('.empty-state-stub').exists()).toBe(false);
  });

  it.each([0, 1])(
    'shows no empty message while the first load is running (%i filters)',
    async (filterCount) => {
      const { context, refs } = makeContext();
      refs.filteredContainers.value = [];
      refs.activeFilterCount.value = filterCount;
      const loading = ref(true);
      mocked.context = { ...context, containers: ref([]), loading };

      const wrapper = mountSubject();
      expect(wrapper.find('.empty-state-stub').exists()).toBe(false);

      loading.value = false;
      await nextTick();
      expect(wrapper.find('.empty-state-stub').exists()).toBe(true);
    },
  );

  it.each(['table', 'cards'])(
    'fills status dots with base tones and keeps labels in text colours (%s)',
    async (mode) => {
      const { context, refs } = makeContext();
      const rows = [makeContainer({ updateKind: null, status: 'running' })];
      refs.containerViewMode.value = mode as 'table' | 'cards';
      refs.filteredContainers.value = rows;
      refs.displayContainers.value = rows;
      refs.renderGroups.value = [{ key: '__flat__', name: null, containers: rows }] as never;
      mocked.context = {
        ...context,
        tableColumns: ref([
          { key: 'name', label: 'Container' },
          { key: 'kind', label: 'Update' },
          { key: 'status', label: 'Status' },
        ]),
      };

      const wrapper = mountSubjectWithRealDataTable(mode === 'cards' ? 800 : 1400);
      await nextTick();

      const dots = wrapper.findAll('span.rounded-full.h-2.w-2');
      expect(dots.length).toBeGreaterThan(0);
      for (const dot of dots) {
        expect(dot.attributes('style')).not.toMatch(/-(text|badge)\)/);
      }
      expect(wrapper.html()).toContain('color: var(--dd-success-text)');
    },
  );

  it('shows empty state and clears filters', async () => {
    const { context, refs, spies } = makeContext();
    refs.filteredContainers.value = [];
    refs.activeFilterCount.value = 1;
    refs.filterSearch.value = 'needle';
    mocked.context = context;

    const wrapper = mountSubject();
    const clear = wrapper.get('.empty-clear');
    await clear.trigger('click');

    expect(spies.clearFilters).toHaveBeenCalledTimes(1);
  });

  it('shows maturity-blocked policy indicator when list policy state is blocked', async () => {
    const maturityBlocked = makeContainer({
      id: 'c-mature',
      name: 'epsilon',
      newTag: null,
      updateKind: null,
      status: 'running',
    });
    const { context, refs } = makeContext();
    refs.filteredContainers.value = [maturityBlocked];
    refs.displayContainers.value = [maturityBlocked];
    refs.renderGroups.value = [
      {
        key: 'group-maturity',
        name: 'group-maturity',
        containers: [maturityBlocked],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    expect(wrapper.find('[aria-label="Maturity-blocked updates"]').exists()).toBe(true);
  });

  it('checks countdown eligibility once for a burst of inventory changes', async () => {
    const policy = vi.fn(() => ({ liftableAt: undefined }));
    const { context, refs } = makeContext({ getContainerListPolicyState: policy });
    mocked.context = context;
    mountSubject();
    await nextTick();
    policy.mockClear();

    for (let index = 0; index < 20; index++) {
      refs.displayContainers.value.push(makeContainer({ id: String(index) }));
    }
    expect(policy).not.toHaveBeenCalled();
    await nextTick();
    expect(policy).toHaveBeenCalledTimes(20);
  });

  it('shows a live countdown label next to the maturity icon in list and card views', async () => {
    const maturing = makeContainer({ id: 'c-zeta', name: 'zeta', newTag: null, updateKind: null });
    const { context, refs } = makeContext();
    refs.filteredContainers.value = [maturing];
    refs.displayContainers.value = [maturing];
    refs.renderGroups.value = [
      {
        key: 'group-zeta',
        name: 'group-zeta',
        containers: [maturing],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const labels = wrapper.findAll('[data-test="maturity-countdown-label"]');
    expect(labels.length).toBeGreaterThan(0);
    expect(labels[0].text()).toMatch(/^3h \d+m$/);
  });

  it('omits the countdown label when the maturity block has no liftableAt', async () => {
    const maturing = makeContainer({
      id: 'c-eps',
      name: 'epsilon',
      newTag: null,
      updateKind: null,
    });
    const { context, refs } = makeContext();
    refs.filteredContainers.value = [maturing];
    refs.displayContainers.value = [maturing];
    refs.renderGroups.value = [
      {
        key: 'group-eps',
        name: 'group-eps',
        containers: [maturing],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    expect(wrapper.find('[data-test="maturity-countdown-label"]').exists()).toBe(false);
  });

  it('keeps the stack Update all button visible when all updates are security-blocked', async () => {
    const blockedA = makeContainer({
      id: 'c-blocked-a',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'blocked',
      status: 'running',
    });
    const blockedB = makeContainer({
      id: 'c-blocked-b',
      name: 'beta',
      newTag: '1.1.0',
      updateKind: 'minor',
      bouncer: 'blocked',
      status: 'running',
    });

    const { context, refs, spies } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = [blockedA, blockedB];
    refs.displayContainers.value = [blockedA, blockedB];
    refs.renderGroups.value = [
      {
        key: 'stack-blocked',
        name: 'stack-blocked',
        containers: [blockedA, blockedB],
        containerCount: 2,
        updatesAvailable: 2,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();

    const updateAllButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Update all'));

    expect(updateAllButton).toBeDefined();
    expect(updateAllButton!.attributes('disabled')).toBeDefined();
    expect(updateAllButton!.find('[data-icon="lock"]').exists()).toBe(true);

    await updateAllButton!.trigger('click');
    expect(spies.updateAllInGroup).not.toHaveBeenCalled();
  });

  it('covers group-header disabled states and disabled table action click handler', async () => {
    const item = makeContainer({
      id: 'c-disabled',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'safe',
      status: 'running',
    });
    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.containerActionsEnabled.value = false;
    refs.groupUpdateInProgress.value = new Set(['stack-disabled']);
    refs.actionInProgress.value = new Map([['c-disabled', 'update']]);
    refs.filteredContainers.value = [item];
    refs.displayContainers.value = [item];
    refs.renderGroups.value = [
      {
        key: 'stack-disabled',
        name: 'stack-disabled',
        containers: [item],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    const tableLockBtns = wrapper.findAll('button[disabled]');
    const tableLockBtn = tableLockBtns[0];
    expect(tableLockBtn).toBeDefined();
    (tableLockBtn!.element as HTMLButtonElement).disabled = false;
    await tableLockBtn!.trigger('click');
  });

  it('disables only the matching same-named row when actionInProgress is keyed by id', async () => {
    const localNode = makeContainer({
      id: 'c-local',
      name: 'tdarr_node',
      server: 'Datavault',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'safe',
      status: 'running',
    });
    const remoteNode = makeContainer({
      id: 'c-remote',
      name: 'tdarr_node',
      server: 'Tmvault',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'safe',
      status: 'running',
    });

    const { context, refs } = makeContext();
    refs.filteredContainers.value = [localNode, remoteNode];
    refs.displayContainers.value = [localNode, remoteNode];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [localNode, remoteNode],
        containerCount: 2,
        updatesAvailable: 2,
        updatableCount: 2,
      },
    ];
    refs.tableActionStyle.value = 'icons';
    refs.actionInProgress.value = new Map([['c-local', 'update']]);
    mocked.context = context;

    const wrapper = mountSubject();
    const updateButtons = iconButtons(wrapper, 'cloud-download');

    expect(updateButtons).toHaveLength(2);
    expect(
      updateButtons.filter((button) => button.attributes('disabled') !== undefined),
    ).toHaveLength(1);
  });

  it('covers compact table badge branches across kind/maturity/policy/status variants', async () => {
    const majorBlocked = makeContainer({
      id: 'c-k1',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'blocked',
      status: 'running',
      server: 'local-main',
    });
    const minorUnsafe = makeContainer({
      id: 'c-k2',
      name: 'beta',
      newTag: '1.2.0',
      updateKind: 'minor',
      bouncer: 'unsafe',
      status: 'stopped',
      server: 'remote-east',
    });
    const patchSafe = makeContainer({
      id: 'c-k3',
      name: 'gamma',
      newTag: '1.0.1',
      updateKind: 'patch',
      bouncer: 'safe',
      status: 'running',
      server: 'remote-west',
    });
    const digestSafe = makeContainer({
      id: 'c-k4',
      name: 'delta',
      newTag: 'sha256:abc',
      updateKind: 'digest',
      bouncer: 'safe',
      status: 'stopped',
      server: 'local-backup',
    });

    const { context, refs } = makeContext();
    const containers = [majorBlocked, minorUnsafe, patchSafe, digestSafe];
    refs.isCompact.value = true;
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: containers.length,
        updatableCount: containers.length,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    expect(wrapper.text()).toContain('alpha');
    expect(wrapper.text()).toContain('delta');
    // Bouncer-blocked pill and the plain-language same-tag image label.
    expect(wrapper.text()).toContain('Security hold');
    expect(wrapper.text()).toContain('Image update');
    const digestState = rowByName(wrapper, 'delta').get('[data-test="container-update-state"]');
    expect(digestState.get('.font-semibold').attributes('title')).toBe(
      'The tag 1.0.0 now points to a different image build. Redeploy to pull the new image; the version tag itself has not changed.',
    );
  });

  it('covers in-progress branches for icon and button-style table actions', async () => {
    const updatable = makeContainer({
      id: 'c-progress-1',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'safe',
      status: 'running',
    });
    const runningNoTag = makeContainer({
      id: 'c-progress-2',
      name: 'beta',
      newTag: null,
      status: 'running',
      bouncer: 'unsafe',
    });
    const stoppedNoTag = makeContainer({
      id: 'c-progress-3',
      name: 'gamma',
      newTag: null,
      status: 'stopped',
      bouncer: 'safe',
    });

    const { context, refs } = makeContext();
    const containers = [updatable, runningNoTag, stoppedNoTag];
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    refs.tableActionStyle.value = 'buttons';
    refs.actionInProgress.value = new Map([['c-progress-1', 'update']]);
    mocked.context = context;

    const wrapper = mountSubject();
    expect(wrapper.text()).toContain('alpha');

    refs.actionInProgress.value = new Map([['c-progress-2', 'update']]);
    await nextTick();
    refs.actionInProgress.value = new Map([['c-progress-3', 'update']]);
    await nextTick();

    refs.tableActionStyle.value = 'icons';
    refs.actionInProgress.value = new Map([['c-progress-3', 'update']]);
    await nextTick();
  });

  it('shows an explicit updating status for in-progress table rows', () => {
    const updatable = makeContainer({
      id: 'c-progress-1',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'safe',
      status: 'running',
    });

    const { context, refs } = makeContext();
    refs.filteredContainers.value = [updatable];
    refs.displayContainers.value = [updatable];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [updatable],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    refs.actionInProgress.value = new Map([['c-progress-1', 'update']]);
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');

    expect(row.classes()).toContain('dd-row-updating');
    expect(row.text()).toContain('Updating');
  });

  it('applies dd-row-scanning to scanning rows so the overlay chip stays anchored', () => {
    const scanning = makeContainer({
      id: 'c-scan-1',
      name: 'alpha',
      newTag: null,
      bouncer: 'safe',
      status: 'running',
    });

    const { context, refs } = makeContext();
    refs.filteredContainers.value = [scanning];
    refs.displayContainers.value = [scanning];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [scanning],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    refs.actionInProgress.value = new Map([['c-scan-1', 'scan']]);
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');

    expect(row.classes()).toContain('dd-row-scanning');
    expect(row.classes()).not.toContain('dd-row-updating');
    expect(row.classes()).not.toContain('pointer-events-none');
  });

  it('prefers dd-row-updating over dd-row-scanning when a row is both updating and scanning', () => {
    const both = makeContainer({
      id: 'c-both-1',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'safe',
      status: 'running',
    });

    const { context, refs } = makeContext({ isContainerScanInProgress: () => true });
    refs.filteredContainers.value = [both];
    refs.displayContainers.value = [both];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [both],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    refs.actionInProgress.value = new Map([['c-both-1', 'update']]);
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');

    expect(row.classes()).toContain('dd-row-updating');
    expect(row.classes()).toContain('pointer-events-none');
    expect(row.classes()).not.toContain('dd-row-scanning');
  });

  it('leaves table row class empty for non-scanning, non-locked rows', () => {
    const idle = makeContainer({
      id: 'c-idle-1',
      name: 'alpha',
      newTag: null,
      bouncer: 'safe',
      status: 'running',
    });

    const { context, refs } = makeContext();
    refs.filteredContainers.value = [idle];
    refs.displayContainers.value = [idle];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [idle],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    refs.actionInProgress.value = new Map();
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');

    expect(row.classes()).not.toContain('dd-row-scanning');
    expect(row.classes()).not.toContain('dd-row-updating');
  });

  it('keeps ghost rows dimmed and labeled updating while pending', () => {
    const pendingGhost = makeContainer({
      id: 'c-pending-1',
      name: 'alpha',
      newTag: null,
      status: 'running',
      bouncer: 'safe',
      _pending: true as const,
    });

    const { context, refs } = makeContext();
    refs.filteredContainers.value = [pendingGhost];
    refs.displayContainers.value = [pendingGhost];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [pendingGhost],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');

    expect(row.classes()).toContain('dd-row-updating');
    expect(row.text()).toContain('Updating');
  });

  it('renders phase-only queued labels for grouped rows', () => {
    const queued = makeContainer({
      id: 'c-queued-1',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      status: 'running',
    });

    const { context, refs } = makeContext();
    refs.filteredContainers.value = [queued];
    refs.displayContainers.value = [queued];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [queued],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    refs.groupUpdateQueue.value = new Set(['c-queued-1']);
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');

    expect(row.text()).toContain('Queued');
    expect(row.text()).not.toContain('2 of 3');
  });

  it('shows frozen batch progress in the grouped header — counter starts at 0', () => {
    const updating = makeContainer({
      id: 'c-updating',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      updateOperation: {
        id: 'op-1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-11T12:00:00.000Z',
      },
    });
    const queued = makeContainer({
      id: 'c-queued',
      name: 'beta',
      newTag: '2.0.0',
      updateKind: 'major',
      updateOperation: {
        id: 'op-2',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-11T12:00:01.000Z',
      },
    });
    const done = makeContainer({
      id: 'c-done',
      name: 'gamma',
      newTag: null,
      status: 'running',
    });

    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = [updating, queued, done];
    refs.displayContainers.value = [updating, queued, done];
    refs.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [updating, queued, done],
        containerCount: 3,
        updatesAvailable: 2,
        updatableCount: 2,
      },
    ];
    useUpdateBatches().captureBatch('stack-a', 3);
    mocked.context = context;

    const wrapper = mountSubject();

    // Counter starts at 0 — ticks only as terminal SSE events arrive.
    expect(wrapper.text()).toContain('Updating stack · 0 of 3 done');
  });

  it('ticks the batch counter as terminal SSE events arrive', async () => {
    const c1 = makeContainer({
      id: 'c-1',
      name: 'alpha',
      newTag: '2.0.0',
      updateKind: 'major',
      updateOperation: {
        id: 'op-1',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-28T00:00:00.000Z',
      },
    });
    const c2 = makeContainer({
      id: 'c-2',
      name: 'beta',
      newTag: '2.0.0',
      updateKind: 'major',
      updateOperation: {
        id: 'op-2',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-28T00:00:00.000Z',
      },
    });

    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = [c1, c2];
    refs.displayContainers.value = [c1, c2];
    refs.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [c1, c2],
        containerCount: 2,
        updatesAvailable: 2,
        updatableCount: 2,
      },
    ];
    useUpdateBatches().captureBatch('stack-a', 2);
    mocked.context = context;

    const wrapper = mountSubject();
    expect(wrapper.text()).toContain('Updating stack · 0 of 2 done');

    // First terminal event
    useEventStreamStore().publish('update-applied', { containerId: 'c-1' });
    await nextTick();
    expect(wrapper.text()).toContain('Updating stack · 1 of 2 done');

    // Second terminal event
    useEventStreamStore().publish('update-applied', { containerId: 'c-2' });
    await nextTick();
    expect(wrapper.text()).toContain('Updating stack · 2 of 2 done');
    wrapper.unmount();
  });

  it('increments failed count on update-failed', async () => {
    const c1 = makeContainer({ id: 'c-1', name: 'alpha', newTag: '2.0.0', updateKind: 'major' });
    const c2 = makeContainer({ id: 'c-2', name: 'beta', newTag: '2.0.0', updateKind: 'major' });

    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = [c1, c2];
    refs.displayContainers.value = [c1, c2];
    refs.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [c1, c2],
        containerCount: 2,
        updatesAvailable: 2,
        updatableCount: 2,
      },
    ];
    useUpdateBatches().captureBatch('stack-a', 2);
    mocked.context = context;

    const wrapper = mountSubject();

    useEventStreamStore().publish('update-failed', { containerId: 'c-1' });
    await nextTick();
    wrapper.unmount();

    const batch = useUpdateBatches().getBatch('stack-a');
    expect(batch?.failedCount).toBe(1);
    expect(batch?.succeededCount).toBe(0);
  });

  it('counts each container once when batch-update-completed arrives between the per-container events', async () => {
    const c1 = makeContainer({ id: 'c-1', name: 'alpha', newTag: '2.0.0', updateKind: 'major' });
    const c2 = makeContainer({ id: 'c-2', name: 'beta', newTag: '2.0.0', updateKind: 'major' });

    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = [c1, c2];
    refs.displayContainers.value = [c1, c2];
    refs.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [c1, c2],
        containerCount: 2,
        updatesAvailable: 2,
        updatableCount: 2,
      },
    ];
    useUpdateBatches().captureBatch('stack-a', 2);
    mocked.context = context;

    // The real operations store applies batch-update-completed (batch summary
    // plus per-item operations); the counters must not move because of it.
    const operations = useOperationStore();
    operations.start();
    const wrapper = mountSubject();
    try {
      useEventStreamStore().publish('update-applied', { containerId: 'c-1', operationId: 'op-1' });
      await nextTick();
      expect(useUpdateBatches().getBatch('stack-a')).toMatchObject({
        succeededCount: 1,
        failedCount: 0,
      });

      useEventStreamStore().publish('batch-update-completed', {
        batchId: 'batch-1',
        total: 2,
        succeeded: 1,
        failed: 1,
        durationMs: 1000,
        items: [
          {
            operationId: 'op-1',
            containerId: 'c-1',
            containerName: 'alpha',
            status: 'succeeded',
          },
          { operationId: 'op-2', containerId: 'c-2', containerName: 'beta', status: 'failed' },
        ],
        timestamp: '2026-12-14T12:00:00.000Z',
      });
      await nextTick();
      expect(operations.batchSummaries['batch-1']).toMatchObject({ succeeded: 1, failed: 1 });
      expect(useUpdateBatches().getBatch('stack-a')).toMatchObject({
        succeededCount: 1,
        failedCount: 0,
      });

      useEventStreamStore().publish('update-failed', { containerId: 'c-2', operationId: 'op-2' });
      await nextTick();
      expect(useUpdateBatches().getBatch('stack-a')).toMatchObject({
        succeededCount: 1,
        failedCount: 1,
      });
    } finally {
      wrapper.unmount();
      operations.stop();
    }
  });

  it('stops ticking the counters once unmounted', async () => {
    const c1 = makeContainer({ id: 'c-1', name: 'alpha', newTag: '2.0.0', updateKind: 'major' });

    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = [c1];
    refs.displayContainers.value = [c1];
    refs.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [c1],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    useUpdateBatches().captureBatch('stack-a', 2);
    mocked.context = context;

    const wrapper = mountSubject();
    wrapper.unmount();
    useEventStreamStore().publish('update-applied', { containerId: 'c-1' });
    useEventStreamStore().publish('update-failed', { containerId: 'c-1' });

    expect(useUpdateBatches().getBatch('stack-a')).toMatchObject({
      succeededCount: 0,
      failedCount: 0,
    });
  });

  it('renders the standardized source, release, and registry quick-link group in table rows (#295)', async () => {
    const container = makeContainer({
      id: 'c-table-actions-links',
      name: 'grafana',
      newTag: '12.3.3',
      updateKind: 'patch',
      sourceRepo: 'github.com/grafana/grafana',
      releaseLink: 'https://github.com/grafana/grafana/releases/tag/v12.3.3',
      registry: 'custom',
      registryName: 'registry.example.com',
      registryUrl: 'https://registry.example.com/v2',
    });
    const { context, refs, spies } = makeContext();
    refs.filteredContainers.value = [container];
    refs.displayContainers.value = [container];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [container],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const group = wrapper.get('.links-cell-stub').get('[data-test="container-quick-links"]');
    expectContainerQuickLinks(group, 'registry.example.com');

    const rowSelectionsBeforeLinkClicks = spies.selectContainer.mock.calls.length;
    for (const action of group.findAll(QUICK_LINK_SELECTOR)) {
      action.element.addEventListener('click', (event) => event.preventDefault(), { once: true });
      await action.trigger('click');
    }
    expect(spies.selectContainer).toHaveBeenCalledTimes(rowSelectionsBeforeLinkClicks);
  });

  it('keeps resource shortcuts in the row More menu when the Resources column is hidden (#498)', async () => {
    const container = makeContainer({
      id: 'c-hidden-resources',
      name: 'grafana',
      sourceRepo: 'github.com/grafana/grafana',
      releaseLink: 'https://github.com/grafana/grafana/releases/tag/v12.3.3',
      registry: 'custom',
      registryName: 'registry.example.com',
      registryUrl: 'https://registry.example.com/v2',
    });
    const { context, refs } = makeContext();
    refs.filteredContainers.value = [container];
    refs.displayContainers.value = [container];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    context.hiddenColumnKeys.value = ['links'];
    refs.openActionsMenu.value = container.id;
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const resources = wrapper.get('[data-test="actions-menu-resource-actions"]');
    expect(resources.text()).toContain('Resources');
    expectContainerQuickLinks(
      resources.get('[data-test="container-quick-links"]'),
      'registry.example.com',
    );
  });

  it('renders the doc, changelog and upstream label links in table rows and in More when the Resources column is hidden', async () => {
    const container = makeContainer({
      id: 'c-label-links',
      name: 'grafana',
      links: {
        doc: 'https://docs.example.test',
        changelog: 'https://example.test/changes',
        upstream: 'https://github.com/upstream/project',
      },
    });
    const { context, refs } = makeContext();
    refs.filteredContainers.value = [container];
    refs.displayContainers.value = [container];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const labelLinkIds = (group: {
      findAll: (selector: string) => Array<{ attributes: (name: string) => string | undefined }>;
    }) =>
      group
        .findAll(
          '[data-test="doc-link"], [data-test="changelog-link"], [data-test="upstream-link"]',
        )
        .map((action) => action.attributes('data-test'));
    expect(labelLinkIds(wrapper.get('.links-cell-stub'))).toEqual([
      'doc-link',
      'changelog-link',
      'upstream-link',
    ]);

    context.hiddenColumnKeys.value = ['links'];
    refs.openActionsMenu.value = container.id;
    await nextTick();

    const resources = wrapper.get('[data-test="actions-menu-resource-actions"]');
    expect(labelLinkIds(resources)).toEqual(['doc-link', 'changelog-link', 'upstream-link']);
  });

  it('does not duplicate resource shortcuts in More while the Resources column is visible', async () => {
    const container = makeContainer({
      id: 'c-visible-resources',
      name: 'grafana',
      sourceRepo: 'github.com/grafana/grafana',
    });
    const { context, refs } = makeContext();
    refs.filteredContainers.value = [container];
    refs.displayContainers.value = [container];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    refs.openActionsMenu.value = container.id;
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    expect(wrapper.find('[data-test="actions-menu-resource-actions"]').exists()).toBe(false);
  });

  it('does not duplicate hidden table Resources in the card More menu', async () => {
    const container = makeContainer({
      id: 'c-card-hidden-resources',
      name: 'grafana-card',
      sourceRepo: 'github.com/grafana/grafana',
    });
    const { wrapper, context, refs } = await mountCardsWithContainers([container], 800);
    context.hiddenColumnKeys.value = ['links'];
    refs.openActionsMenu.value = container.id;
    await nextTick();

    expect(
      cardByName(wrapper, 'grafana-card')
        .find('[data-test="container-card-resource-actions"]')
        .find('[data-test="container-quick-links"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[data-test="actions-menu-resource-actions"]').exists()).toBe(false);
  });

  it('does not duplicate hidden table Resources during forced card reflow', async () => {
    const container = makeContainer({
      id: 'c-forced-card-resources',
      name: 'grafana-forced-card',
      sourceRepo: 'github.com/grafana/grafana',
    });
    const { context, refs } = makeContext();
    context.hiddenColumnKeys.value = ['links'];
    refs.filteredContainers.value = [container];
    refs.displayContainers.value = [container];
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    refs.openActionsMenu.value = container.id;
    mocked.context = context;

    const wrapper = mountSubjectWithRealDataTable(500);
    await nextTick();

    expect(refs.containerCardReflowForced.value).toBe(true);
    expect(
      cardByName(wrapper, 'grafana-forced-card')
        .find('[data-test="container-card-resource-actions"]')
        .find('[data-test="container-quick-links"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[data-test="actions-menu-resource-actions"]').exists()).toBe(false);
  });

  it('renders each table quick link independently when the other link data is absent (#295)', async () => {
    const sourceOnly = makeContainer({
      id: 'c-source-only',
      name: 'source-only',
      sourceRepo: 'github.com/example/source-only',
      registry: 'dockerhub',
    });
    const releaseOnly = makeContainer({
      id: 'c-release-only',
      name: 'release-only',
      releaseLink: 'https://example.test/releases/1.0.0',
      registry: 'dockerhub',
    });
    const registryOnly = makeContainer({
      id: 'c-registry-only',
      name: 'registry-only',
      registry: 'ghcr',
      registryName: 'ghcr.io',
      registryUrl: 'https://ghcr.io/v2',
    });
    const containers = [sourceOnly, releaseOnly, registryOnly];
    const { context, refs } = makeContext();
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers,
        containerCount: containers.length,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const rows = wrapper.findAll('.table-row-stub');
    expect(quickLinkTestIds(rows[0].get('[data-test="container-quick-links"]'))).toEqual([
      'project-link',
      'registry-link',
    ]);
    expect(quickLinkTestIds(rows[1].get('[data-test="container-quick-links"]'))).toEqual([
      'release-link',
      'registry-link',
    ]);
    expect(quickLinkTestIds(rows[2].get('[data-test="container-quick-links"]'))).toEqual([
      'registry-link',
    ]);
  });

  it('flat-mode tableRows reads from renderGroups[0].containers, not displayContainers', async () => {
    const containerA = makeContainer({ id: 'c-a', name: 'alpha' });
    const containerB = makeContainer({ id: 'c-b', name: 'beta' });
    const { context, refs } = makeContext();
    refs.groupByStack.value = false;
    // renderGroups holds only containerA
    refs.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [containerA],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    // displayContainers holds both — if tableRows reads here, 2 rows would render
    refs.displayContainers.value = [containerA, containerB];
    refs.filteredContainers.value = [containerA, containerB];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    // Only 1 row should render because tableRows sources from renderGroups[0].containers
    const rows = wrapper.findAll('.table-row-stub');
    expect(rows).toHaveLength(1);
  });

  it('tableRows falls back to displayContainers when renderGroups is empty', async () => {
    const oneContainer = makeContainer({ id: 'c-only', name: 'only' });
    const { context, refs } = makeContext();
    refs.groupByStack.value = false;
    // renderGroups is empty — flat branch falls back to displayContainers
    refs.renderGroups.value = [];
    refs.displayContainers.value = [oneContainer];
    refs.filteredContainers.value = [oneContainer];
    mocked.context = context;

    const wrapper = mountSubject();
    await nextTick();

    const rows = wrapper.findAll('.table-row-stub');
    expect(rows).toHaveLength(1);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Per-container counter increments (batch progress display)
  // ──────────────────────────────────────────────────────────────────────────

  function mountWithGroup(groupKey: string, groupName: string, containers: Container[]) {
    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = containers;
    refs.displayContainers.value = containers;
    refs.renderGroups.value = [
      {
        key: groupKey,
        name: groupName,
        containers,
        containerCount: containers.length,
        updatesAvailable: containers.length,
        updatableCount: containers.length,
      },
    ];
    mocked.context = context;
    return mountSubject();
  }

  it('ignores terminal events for unknown containers (no batch active)', async () => {
    const c1 = makeContainer({ id: 'c-1', name: 'alpha' });
    const wrapper = mountWithGroup('stack-a', 'stack-a', [c1]);
    // No batch captured

    useEventStreamStore().publish('update-applied', { containerId: 'c-1' });
    await nextTick();
    wrapper.unmount();

    // No batch captured, so no counter change
    expect(useUpdateBatches().getBatch('stack-a')).toBeUndefined();
  });

  it('ignores terminal events for containers not in any group', async () => {
    const c1 = makeContainer({ id: 'c-1', name: 'alpha' });
    const wrapper = mountWithGroup('stack-a', 'stack-a', [c1]);
    useUpdateBatches().captureBatch('stack-a', 1);

    useEventStreamStore().publish('update-applied', { containerId: 'not-in-group' });
    await nextTick();
    wrapper.unmount();

    expect(useUpdateBatches().getBatch('stack-a')?.succeededCount).toBe(0);
  });

  it('ignores update-applied with missing containerId', async () => {
    const c1 = makeContainer({ id: 'c-1', name: 'alpha' });
    const wrapper = mountWithGroup('stack-a', 'stack-a', [c1]);
    useUpdateBatches().captureBatch('stack-a', 1);

    useEventStreamStore().publish('update-applied', {});
    await nextTick();
    wrapper.unmount();

    expect(useUpdateBatches().getBatch('stack-a')?.succeededCount).toBe(0);
  });

  it('ignores update-failed with missing containerId', async () => {
    const c1 = makeContainer({ id: 'c-1', name: 'alpha' });
    const wrapper = mountWithGroup('stack-a', 'stack-a', [c1]);
    useUpdateBatches().captureBatch('stack-a', 1);

    useEventStreamStore().publish('update-failed', {});
    await nextTick();
    wrapper.unmount();

    expect(useUpdateBatches().getBatch('stack-a')?.failedCount).toBe(0);
  });

  it('holds batch at Y of Y for ~1500ms before clearing', async () => {
    vi.useFakeTimers();

    const c1 = makeContainer({ id: 'c-1', name: 'alpha' });
    const c2 = makeContainer({ id: 'c-2', name: 'beta' });

    const { context, refs } = makeContext();
    refs.groupByStack.value = true;
    refs.filteredContainers.value = [c1, c2];
    refs.displayContainers.value = [c1, c2];
    refs.renderGroups.value = [
      {
        key: 'stack-a',
        name: 'stack-a',
        containers: [c1, c2],
        containerCount: 2,
        updatesAvailable: 2,
        updatableCount: 2,
      },
    ];
    useUpdateBatches().captureBatch('stack-a', 2);
    mocked.context = context;

    mountSubject();

    // Both containers complete
    useEventStreamStore().publish('update-applied', { containerId: 'c-1' });
    useEventStreamStore().publish('update-applied', { containerId: 'c-2' });
    await nextTick();

    // Batch still present — within the hold window
    expect(useUpdateBatches().getBatch('stack-a')).toBeDefined();

    // Advance just before the hold expires
    vi.advanceTimersByTime(1400);
    expect(useUpdateBatches().getBatch('stack-a')).toBeDefined();

    // Advance past the hold
    vi.advanceTimersByTime(200);
    expect(useUpdateBatches().getBatch('stack-a')).toBeUndefined();

    vi.useRealTimers();
  });

  describe('cancel update control reads the operations store', () => {
    // The pinia is shared across this file, so every row gets its own id.
    let cancelRowCounter = 0;
    function mountCancelRow(seed?: Parameters<typeof seedOperation>[2]) {
      cancelRowCounter += 1;
      const container = makeContainer({
        id: `c-cancel-${cancelRowCounter}`,
        name: 'alpha',
        newTag: '2.0.0',
        updateKind: 'major',
        bouncer: 'safe',
        status: 'running',
      });
      if (seed) {
        seedOperation(pinia, container, seed);
      }
      const { context, refs } = makeContext({ cancelUpdate: vi.fn() });
      refs.filteredContainers.value = [container];
      refs.displayContainers.value = [container];
      refs.renderGroups.value = [
        {
          key: '__flat__',
          name: null,
          containers: [container],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
      ];
      mocked.context = context;
      return { wrapper: mountSubject(), context, container };
    }

    function cancelButtons(wrapper: ReturnType<typeof mountSubject>) {
      return wrapper
        .findAllComponents(AppIconButton)
        .filter((button) => button.props('icon') === 'x' && button.props('variant') === 'danger');
    }

    it('hides the cancel button when the store has no operation for the row', () => {
      const { wrapper } = mountCancelRow();
      expect(cancelButtons(wrapper)).toHaveLength(0);
    });

    it.each(['queued', 'in-progress'] as const)(
      'shows the cancel button for a %s operation in the store',
      async (status) => {
        const { wrapper, context, container } = mountCancelRow({
          operationId: `op-cancel-${status}`,
          status,
        });
        const buttons = cancelButtons(wrapper);
        expect(buttons.length).toBeGreaterThan(0);
        await buttons[0].trigger('click');
        expect(context.cancelUpdate).toHaveBeenCalledTimes(1);
        expect(context.cancelUpdate.mock.calls[0][0].id).toBe(container.id);
      },
    );
  });

  describe('phase-aware in-progress badge labels', () => {
    function mountWithPhase(phase: string | undefined) {
      const container = makeContainer({
        id: `c-phase-${phase}`,
        name: 'alpha',
        newTag: '2.0.0',
        updateKind: 'major',
        bouncer: 'safe',
        status: 'running',
        // The mocked context's status predicates read this fixture; the phase
        // label must come from the operations store, so it carries a decoy phase.
        updateOperation: {
          id: 'op-1',
          status: 'in-progress',
          phase: 'queued',
          updatedAt: '2026-04-01T12:00:00.000Z',
        },
      });
      seedOperation(pinia, container, {
        operationId: 'op-1',
        status: 'in-progress',
        phase: phase as any,
      });

      const { context, refs } = makeContext();
      refs.filteredContainers.value = [container];
      refs.displayContainers.value = [container];
      refs.renderGroups.value = [
        {
          key: '__flat__',
          name: null,
          containers: [container],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
      ];
      mocked.context = context;
      return mountSubject();
    }

    it('shows "Scanning…" badge for phase scanning', () => {
      const wrapper = mountWithPhase('scanning');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Scanning…');
    });

    it('shows "Pulling…" badge for phase pulling', () => {
      const wrapper = mountWithPhase('pulling');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Pulling…');
    });

    it('shows "Updating" badge for unknown/removed phase signature-verifying (falls through to default)', () => {
      const wrapper = mountWithPhase('signature-verifying');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Updating');
    });

    it('shows "Generating SBOM…" badge for phase sbom-generating', () => {
      const wrapper = mountWithPhase('sbom-generating');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Generating SBOM…');
    });

    it('shows "Health-checking…" badge for phase health-gate', () => {
      const wrapper = mountWithPhase('health-gate');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Health-checking…');
    });

    it('shows "Finalizing…" badge for phase health-gate-passed', () => {
      const wrapper = mountWithPhase('health-gate-passed');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Finalizing…');
    });

    it('shows "Rolling back…" badge for phase rollback-started', () => {
      const wrapper = mountWithPhase('rollback-started');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Rolling back…');
    });

    it('shows "Rolling back…" badge for phase rollback-deferred', () => {
      const wrapper = mountWithPhase('rollback-deferred');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Rolling back…');
    });

    it('shows "Updating" badge for an unknown phase', () => {
      const wrapper = mountWithPhase('some-unknown-phase');
      expect(rowByName(wrapper, 'alpha').text()).toContain('Updating');
    });
  });

  describe('digest update row rendering', () => {
    const digestLocal = 'sha256:bcf6335aabbb1234567890abcdef1234567890abcdef1234567890abcdef12';
    const digestRemote = 'sha256:deadbeefcafe1234567890abcdef1234567890abcdef1234567890abcdef12';

    function mountDigestContainer(
      digestOverrides: Partial<Container> = {},
      contextOverrides: Record<string, unknown> = {},
    ) {
      const container = makeContainer({
        id: 'c-digest',
        name: 'alpha',
        currentTag: digestLocal,
        newTag: digestLocal,
        updateKind: 'digest',
        currentDigest: digestLocal,
        newDigest: digestRemote,
        status: 'running',
        bouncer: 'safe',
        ...digestOverrides,
      });
      const { context } = makeContext(contextOverrides);
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
      ];
      mocked.context = context;
      return mountSubject();
    }

    it('renders the short form of currentDigest → newDigest for a digest-pinned update row', async () => {
      const wrapper = mountDigestContainer();
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      expect(text).toContain('sha256:bcf6335aabbb…');
      expect(text).toContain('sha256:deadbeefcafe…');
    });

    it('does NOT render two identical currentTag strings for a digest-pinned update row', async () => {
      const wrapper = mountDigestContainer();
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      // The full raw digest should not appear twice (identical-string bug)
      const occurrences = text.split(digestLocal).length - 1;
      expect(occurrences).toBeLessThan(2);
    });

    it('renders the human-readable tag for a hybrid tag+digest update row (fix #356, #370)', async () => {
      // Hybrid scenario: image has a real tag, digest changed.
      // The version cell must show the tag; the digest delta moves to the tooltip.
      const wrapper = mountDigestContainer({
        currentTag: '14-vectorchord0.4.3-pgvectors0.2.0',
        newTag: '14-vectorchord0.4.3-pgvectors0.2.0',
        isDigestPinned: false,
      });
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      expect(text).toContain('14-vectorchord0.4.3-pgvectors0.2.0');
      expect(text).not.toContain('sha256:bcf6335aabbb…');
      expect(text).not.toContain('sha256:deadbeefcafe…');
    });

    it('renders the human-readable tag for a floating-tag + digest-watch update row (#356)', async () => {
      // Brian's scenario: currentTag is a meaningful tag (`v8.13.2`), digest changed
      // but tag did not. The version cell must show the tag, NOT two sha256 strings.
      const wrapper = mountDigestContainer({
        currentTag: 'v8.13.2',
        newTag: 'v8.13.2',
        isDigestPinned: false,
      });
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      expect(text).toContain('v8.13.2');
      expect(text).not.toContain('sha256:bcf6335aabbb…');
      expect(text).not.toContain('sha256:deadbeefcafe…');
    });

    it('renders the human-readable tag for a linuxserver-style transform tag (#356)', async () => {
      // Reporter's transformed tag like `compose-X-version-9.0.1` — floating-tag
      // alias with digest watch auto-enabled by `da1334a4`.
      const wrapper = mountDigestContainer({
        currentTag: 'compose-X-version-9.0.1',
        newTag: 'compose-X-version-9.0.1',
        isDigestPinned: false,
      });
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      expect(text).toContain('compose-X-version-9.0.1');
      expect(text).not.toContain('sha256:bcf6335aabbb…');
      expect(text).not.toContain('sha256:deadbeefcafe…');
    });

    it('still renders currentTag → newTag for a tag update row', async () => {
      const container = makeContainer({
        id: 'c-tag',
        name: 'alpha',
        currentTag: '1.25',
        newTag: '1.26',
        updateKind: 'minor',
        status: 'running',
        bouncer: 'safe',
      });
      const { context } = makeContext();
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
      ];
      mocked.context = context;
      const wrapper = mountSubject();
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      expect(text).toContain('1.25');
      expect(text).toContain('1.26');
    });

    it('keeps the current tag in the version cell when registryError is set and newTag is null (error surfaces via the registry glyph, not a tag pill)', async () => {
      const container = makeContainer({
        id: 'c-ratelimited',
        name: 'alpha',
        currentTag: '1.0.0',
        newTag: null,
        updateKind: null,
        status: 'running',
        bouncer: 'safe',
        registryError: '429 Too Many Requests',
        registryErrorKind: 'rate-limited',
      } as any);
      const { context } = makeContext();
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;
      const wrapper = mountSubject();
      const row = rowByName(wrapper, 'alpha');
      expect(row.text()).toContain('1.0.0');
      expect(row.text()).not.toContain('Rate limited');
    });

    it('renders the human-readable currentTag for a hybrid both-halves-change row (fix #356, #370)', async () => {
      // Both tag and digest change: e.g. 1.2.3 → 1.2.4 AND sha256:aaa → sha256:bbb.
      // updateKind is 'digest' so the component takes the non-pinned digest branch.
      // It renders currentTag; the digest delta moves to the tooltip.
      const wrapper = mountDigestContainer({
        currentTag: '1.2.3',
        newTag: '1.2.4',
        isDigestPinned: false,
        updateKind: 'digest',
      });
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      // currentTag is shown
      expect(text).toContain('1.2.3');
      // digest delta is NOT shown in cell text (it's in the tooltip)
      expect(text).not.toContain('sha256:bcf6335aabbb…');
      expect(text).not.toContain('sha256:deadbeefcafe…');
    });

    it('does NOT render two identical full digest strings for a hybrid both-halves-change row (regression)', async () => {
      // Regression guard: the full raw digest should not appear twice in the row
      // even when both tag and digest change simultaneously.
      const wrapper = mountDigestContainer({
        currentTag: '1.2.3',
        newTag: '1.2.4',
        isDigestPinned: false,
        updateKind: 'digest',
      });
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      const occurrences = text.split(digestLocal).length - 1;
      expect(occurrences).toBeLessThan(2);
    });

    it('does NOT render the registry-error pill in the version cell when newTag is set', async () => {
      const container = makeContainer({
        id: 'c-ratelimited-with-newtag',
        name: 'alpha',
        currentTag: '1.0.0',
        newTag: '1.1.0',
        updateKind: 'minor',
        status: 'running',
        bouncer: 'safe',
        registryError: '429 Too Many Requests',
        registryErrorKind: 'rate-limited',
      } as any);
      const { context } = makeContext();
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
      ];
      mocked.context = context;
      const wrapper = mountSubject();
      const row = rowByName(wrapper, 'alpha');
      const text = row.text();
      expect(text).toContain('1.0.0');
      expect(text).toContain('1.1.0');
      expect(text).not.toContain('Rate limited');
    });
  });

  /**
   * REGRESSION GUARD — #356 / #370. DO NOT WEAKEN.
   *
   * The Containers list "Version" column must show the human-readable image
   * TAG (never a raw `sha256:` digest) for containers that track a floating
   * or specific tag with digest watch enabled (isDigestPinned === false),
   * even when updateKind === 'digest'. The `sha256:… → sha256:…` digest pair
   * is reserved for digest-PINNED containers (isDigestPinned === true).
   *
   * This bug regressed twice: fixed in #356 (rc.19), re-broken by the rc.20
   * #342 follow-up (commit b40d3db8), reopened as #370. These are negative
   * invariant assertions. If a change makes one of these fail, the change is
   * reintroducing a known user-facing bug — fix the change, not the test.
   */
  describe('#356 / #370 regression guard — Version column never shows raw sha256 for non-digest-pinned containers', () => {
    const digestLocal = 'sha256:bcf6335aabbb1234567890abcdef1234567890abcdef1234567890abcdef12';
    const digestRemote = 'sha256:deadbeefcafe1234567890abcdef1234567890abcdef1234567890abcdef12';

    function mountGuardContainer(overrides: Partial<Container> = {}) {
      const container = makeContainer({
        id: 'c-guard',
        name: 'alpha',
        updateKind: 'digest',
        currentDigest: digestLocal,
        newDigest: digestRemote,
        isDigestPinned: false,
        status: 'running',
        bouncer: 'safe',
        ...overrides,
      });
      const { context } = makeContext();
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
      ];
      mocked.context = context;
      return { wrapper: mountSubject(), container };
    }

    it.each([
      { label: 'floating tag `latest`', currentTag: 'latest', newTag: 'latest' },
      { label: 'specific semver tag `v8.13.2`', currentTag: 'v8.13.2', newTag: 'v8.13.2' },
      {
        label: 'transform-style alias `compose-X-version-9.0.1`',
        currentTag: 'compose-X-version-9.0.1',
        newTag: 'compose-X-version-9.0.1',
      },
    ])(
      'table view — $label shows human-readable tag, never sha256 (non-pinned digest)',
      async ({ currentTag, newTag }) => {
        const { wrapper } = mountGuardContainer({ currentTag, newTag });
        const text = rowByName(wrapper, 'alpha').text();
        expect(text).toContain(currentTag);
        expect(text).not.toContain('sha256:');
      },
    );

    it('table view — hybrid both-halves change (1.2.3 → 1.2.4, digest also changes) shows currentTag, never sha256', async () => {
      const { wrapper } = mountGuardContainer({
        currentTag: '1.2.3',
        newTag: '1.2.4',
        updateKind: 'digest',
        isDigestPinned: false,
      });
      const text = rowByName(wrapper, 'alpha').text();
      expect(text).toContain('1.2.3');
      expect(text).not.toContain('sha256:');
    });

    it('table view — digest-only update shows the short digest change inline in the update-state cell, still no sha256: in the row (#1811)', async () => {
      const { wrapper } = mountGuardContainer({ currentTag: 'latest', newTag: 'latest' });
      const row = rowByName(wrapper, 'alpha');
      const delta = row.find('[data-test="container-update-digest-delta"]');
      expect(delta.exists()).toBe(true);
      expect(delta.text()).toContain('bcf6335');
      expect(delta.text()).toContain('deadbee');
      expect(delta.text()).not.toContain('sha256:');
      expect(delta.attributes('title')).toContain(digestLocal);
      expect(delta.attributes('title')).toContain(digestRemote);
      expect(row.find('[data-test="container-update-state"]').text()).toContain('Image update');
      expect(row.text()).not.toContain('sha256:');
    });

    it('table view — no inline digest change for a tag update', async () => {
      const { wrapper } = mountGuardContainer({
        updateKind: 'patch',
        currentTag: '1.2.3',
        newTag: '1.2.4',
      });
      expect(
        rowByName(wrapper, 'alpha').find('[data-test="container-update-digest-delta"]').exists(),
      ).toBe(false);
    });

    it('counter-case — digest-PINNED container DOES show sha256 in table view (guard is correctly scoped)', async () => {
      // This proves the invariant is specifically about non-pinned containers,
      // not a universal sha256-suppression rule. If this assertion ever breaks,
      // the digest-pinned rendering path is broken, not the guard.
      const container = makeContainer({
        id: 'c-pinned-counter',
        name: 'alpha',
        currentTag: digestLocal,
        newTag: digestLocal,
        updateKind: 'digest',
        currentDigest: digestLocal,
        newDigest: digestRemote,
        isDigestPinned: true,
        status: 'running',
        bouncer: 'safe',
      });
      const { context } = makeContext();
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 1,
          updatableCount: 1,
        },
      ];
      mocked.context = context;
      const wrapper = mountSubject();
      const text = rowByName(wrapper, 'alpha').text();
      expect(text).toContain('sha256:');
    });
  });

  describe('softwareVersion secondary line in version cell', () => {
    function mountWithSoftwareVersion(softwareVersion?: string) {
      const container = makeContainer({
        id: 'c-sv',
        name: 'alpha',
        currentTag: 'latest',
        newTag: null,
        updateKind: null,
        status: 'running',
        bouncer: 'safe',
        softwareVersion,
      });
      const { context } = makeContext();
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;
      return { wrapper: mountSubject(), container };
    }

    it('renders softwareVersion cell with softwareVersion value when present', async () => {
      const { wrapper } = mountWithSoftwareVersion('1.25.5');
      const row = rowByName(wrapper, 'alpha');
      const svCell = row.find('[data-test="container-software-version-col"]');
      expect(svCell.exists()).toBe(true);
      expect(svCell.text()).toBe('1.25.5');
    });

    it('renders softwareVersion cell falling back to currentTag when softwareVersion is absent', async () => {
      const { wrapper } = mountWithSoftwareVersion(undefined);
      const row = rowByName(wrapper, 'alpha');
      const svCell = row.find('[data-test="container-software-version-col"]');
      expect(svCell.exists()).toBe(true);
      expect(svCell.text()).toBe('latest');
    });
  });

  it('renders uptime cell using the shared nowMs timer value', async () => {
    const startedAt = new Date(Date.now() - 30_000).toISOString();
    const container = makeContainer({
      id: 'c-uptime',
      name: 'alpha',
      status: 'running',
      details: { ports: [], volumes: [], env: [], labels: [], startedAt },
    });
    const { context } = makeContext();
    context.filteredContainers.value = [container];
    context.displayContainers.value = [container];
    context.renderGroups.value = [
      {
        key: 'g',
        name: 'g',
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');
    expect(row.text()).toContain('Up ');
  });

  it('shows the exact startedAt timestamp as a tooltip on the uptime cell', async () => {
    const startedAt = new Date(Date.now() - 30_000).toISOString();
    const container = makeContainer({
      id: 'c-uptime-tooltip',
      name: 'alpha',
      status: 'running',
      details: { ports: [], volumes: [], env: [], labels: [], startedAt },
    });
    const { context } = makeContext();
    context.filteredContainers.value = [container];
    context.displayContainers.value = [container];
    context.renderGroups.value = [
      {
        key: 'g',
        name: 'g',
        containers: [container],
        containerCount: 1,
        updatesAvailable: 0,
        updatableCount: 0,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    const row = rowByName(wrapper, 'alpha');
    expect(row.find('.font-mono.dd-text-secondary').attributes('title')).toBe(startedAt);
  });

  describe('ports cell', () => {
    function mountWithPorts(ports: string[], overrides: Partial<Container> = {}) {
      const container = makeContainer({
        id: 'c-ports',
        name: 'alpha',
        status: 'running',
        details: { ports, volumes: [], env: [], labels: [] },
        ...overrides,
      });
      const { context } = makeContext();
      context.filteredContainers.value = [container];
      context.displayContainers.value = [container];
      context.renderGroups.value = [
        {
          key: 'g',
          name: 'g',
          containers: [container],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;
      return mountSubject();
    }

    it('renders a link for a published port with no dd.port.label', () => {
      const wrapper = mountWithPorts(['8080->80/tcp']);
      const row = rowByName(wrapper, 'alpha');
      const link = row.get('[data-test="container-port-link"]');
      expect(link.text()).toBe('8080->80/tcp');
    });

    it('renders a link with the dd.port.label override text when one matches', () => {
      const wrapper = mountWithPorts(['8080->80/tcp'], { portLabel: '80=Web UI' } as any);
      const row = rowByName(wrapper, 'alpha');
      const link = row.get('[data-test="container-port-link"]');
      expect(link.text()).toBe('Web UI');
    });

    it('renders plain text (no link) for an unpublished port', () => {
      const wrapper = mountWithPorts(['443/tcp']);
      const row = rowByName(wrapper, 'alpha');
      expect(row.find('[data-test="container-port-link"]').exists()).toBe(false);
      expect(row.get('[data-test="container-port-text"]').text()).toBe('443/tcp');
    });

    it('shows only the first two ports plus an overflow indicator for more than two', () => {
      const wrapper = mountWithPorts(['80/tcp', '443/tcp', '8080->80/tcp']);
      const row = rowByName(wrapper, 'alpha');
      const entries = row.findAll(
        '[data-test="container-port-link"], [data-test="container-port-text"]',
      );
      expect(entries).toHaveLength(2);
      expect(row.text()).toContain('+1');
    });

    it('renders a dash placeholder when the container has no ports', () => {
      const wrapper = mountWithPorts([]);
      const row = rowByName(wrapper, 'alpha');
      expect(row.find('[data-test="container-port-link"]').exists()).toBe(false);
      expect(row.find('[data-test="container-port-text"]').exists()).toBe(false);
      expect(row.text()).toContain('—');
    });
  });

  describe('card view ports and uptime', () => {
    it('shows a ports row on the card for containers with ports', async () => {
      const container = makeContainer({
        id: 'c-card-ports',
        name: 'alpha',
        status: 'running',
        details: { ports: ['8080->80/tcp'], volumes: [], env: [], labels: [] },
      });

      const { wrapper } = await mountCardsWithContainers([container]);
      const card = cardByName(wrapper, 'alpha');
      expect(card.get('[data-test="container-port-link"]').text()).toBe('8080->80/tcp');
    });

    it('caps card ports at three plus an overflow indicator', async () => {
      const container = makeContainer({
        id: 'c-card-ports-overflow',
        name: 'alpha',
        status: 'running',
        details: {
          ports: ['80/tcp', '443/tcp', '8080->80/tcp', '9090->90/tcp'],
          volumes: [],
          env: [],
          labels: [],
        },
      });

      const { wrapper } = await mountCardsWithContainers([container]);
      const card = cardByName(wrapper, 'alpha');
      const entries = card.findAll(
        '[data-test="container-port-link"], [data-test="container-port-text"]',
      );
      expect(entries).toHaveLength(3);
      expect(card.text()).toContain('+1');
    });

    it('hides the ports row on the card when there are no ports', async () => {
      const container = makeContainer({
        id: 'c-card-no-ports',
        name: 'alpha',
        status: 'running',
        details: { ports: [], volumes: [], env: [], labels: [] },
      });

      const { wrapper } = await mountCardsWithContainers([container]);
      const card = cardByName(wrapper, 'alpha');
      expect(card.find('[data-test="container-port-link"]').exists()).toBe(false);
      expect(card.find('[data-test="container-port-text"]').exists()).toBe(false);
    });

    it('shows uptime text on the card footer for a running container with startedAt', async () => {
      const startedAt = new Date(Date.now() - 60_000).toISOString();
      const container = makeContainer({
        id: 'c-card-uptime',
        name: 'alpha',
        status: 'running',
        details: { ports: [], volumes: [], env: [], labels: [], startedAt },
      });

      const { wrapper } = await mountCardsWithContainers([container]);
      const card = cardByName(wrapper, 'alpha');
      const uptime = card.get('[data-test="container-card-uptime"]');
      expect(uptime.text()).toContain('Up ');
      expect(uptime.attributes('title')).toBe(startedAt);
    });

    it('hides card uptime for a stopped container', async () => {
      const startedAt = new Date(Date.now() - 60_000).toISOString();
      const container = makeContainer({
        id: 'c-card-uptime-stopped',
        name: 'alpha',
        status: 'stopped',
        details: { ports: [], volumes: [], env: [], labels: [], startedAt },
      });

      const { wrapper } = await mountCardsWithContainers([container]);
      const card = cardByName(wrapper, 'alpha');
      expect(card.find('[data-test="container-card-uptime"]').exists()).toBe(false);
    });

    it('hides card uptime when startedAt is absent', async () => {
      const container = makeContainer({
        id: 'c-card-uptime-missing',
        name: 'alpha',
        status: 'running',
        details: { ports: [], volumes: [], env: [], labels: [] },
      });

      const { wrapper } = await mountCardsWithContainers([container]);
      const card = cardByName(wrapper, 'alpha');
      expect(card.find('[data-test="container-card-uptime"]').exists()).toBe(false);
    });

    it('refreshes card uptime live as the shared nowMs timer ticks', async () => {
      vi.useFakeTimers();
      try {
        const startedAt = new Date(Date.now() - 1_000).toISOString();
        const container = makeContainer({
          id: 'c-card-uptime-live',
          name: 'alpha',
          status: 'running',
          details: { ports: [], volumes: [], env: [], labels: [], startedAt },
        });

        const { wrapper } = await mountCardsWithContainers([container]);
        const before = cardByName(wrapper, 'alpha')
          .get('[data-test="container-card-uptime"]')
          .text();

        await vi.advanceTimersByTimeAsync(30_000);
        await nextTick();

        const after = cardByName(wrapper, 'alpha')
          .get('[data-test="container-card-uptime"]')
          .text();
        expect(after).not.toBe(before);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('calls recheckContainer when Recheck for updates menu action is clicked', async () => {
    const container = makeContainer({
      id: 'c-recheck',
      name: 'recheck-me',
      newTag: '2.0.0',
      updateKind: 'minor',
      status: 'running',
    });

    const { context, refs, spies } = makeContext();
    context.tableActionStyle.value = 'icons';
    context.filteredContainers.value = [container];
    context.displayContainers.value = [container];
    context.renderGroups.value = [
      {
        key: '__flat__',
        name: null,
        containers: [container],
        containerCount: 1,
        updatesAvailable: 1,
        updatableCount: 1,
      },
    ];
    mocked.context = context;

    const wrapper = mountSubject();
    refs.openActionsMenu.value = 'c-recheck';
    await nextTick();

    const recheckButton = wrapper
      .findAll('button')
      .find((button) => button.text().trim() === 'Recheck for updates');
    expect(recheckButton).toBeDefined();
    await recheckButton!.trigger('click');

    expect(spies.recheckContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-recheck', name: 'recheck-me' }),
    );
    expect(spies.closeActionsMenu).toHaveBeenCalled();
  });

  describe('dependency expansion row (#219)', () => {
    function makeDependencyGraph(): DependencyGraph {
      return {
        nodes: [
          { id: 'c-web', name: 'web', displayName: 'web' },
          { id: 'c-db', name: 'db', displayName: 'db' },
        ],
        edges: [{ from: 'c-web', to: 'c-db', action: 'update', source: 'label' }],
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
    }

    it('shows the dependency toggle only for containers with a dependency or dependent count', async () => {
      const web = makeContainer({ id: 'c-web', name: 'web', dependencyCount: 1 });
      const plain = makeContainer({ id: 'c-plain', name: 'plain' });
      const { context } = makeContext();
      context.filteredContainers.value = [web, plain];
      context.displayContainers.value = [web, plain];
      context.renderGroups.value = [
        {
          key: '__flat__',
          name: null,
          containers: [web, plain],
          containerCount: 2,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;

      const wrapper = mountSubject();
      await nextTick();

      expect(
        rowByName(wrapper, 'web').find('[data-test="container-dependency-toggle"]').exists(),
      ).toBe(true);
      expect(
        rowByName(wrapper, 'plain').find('[data-test="container-dependency-toggle"]').exists(),
      ).toBe(false);
    });

    it('inserts a dependency row directly after the container when expanded, and removes it on collapse', async () => {
      useDependencyGraph().graph.value = makeDependencyGraph();
      const web = makeContainer({ id: 'c-web', name: 'web', dependencyCount: 1 });
      const { context } = makeContext();
      context.filteredContainers.value = [web];
      context.displayContainers.value = [web];
      context.renderGroups.value = [
        {
          key: '__flat__',
          name: null,
          containers: [web],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;

      const wrapper = mountSubject();
      await nextTick();

      expect(wrapper.find('[data-test="container-dependency-row"]').exists()).toBe(false);

      const toggle = () =>
        rowByName(wrapper, 'web').find('[data-test="container-dependency-toggle"]');
      await toggle().trigger('click');
      await nextTick();

      const dependencyRow = wrapper.find('[data-test="container-dependency-row"]');
      expect(dependencyRow.exists()).toBe(true);
      expect(dependencyRow.text()).toContain('Depends on');
      expect(dependencyRow.text()).toContain('db');

      await toggle().trigger('click');
      await nextTick();

      expect(wrapper.find('[data-test="container-dependency-row"]').exists()).toBe(false);
    });

    it('never selects the container when the dependency row or its toggle is clicked', async () => {
      useDependencyGraph().graph.value = makeDependencyGraph();
      useDependencyGraph().toggleExpanded('c-web');
      const web = makeContainer({ id: 'c-web', name: 'web', dependencyCount: 1 });
      const { context, spies } = makeContext();
      context.filteredContainers.value = [web];
      context.displayContainers.value = [web];
      context.renderGroups.value = [
        {
          key: '__flat__',
          name: null,
          containers: [web],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;

      const wrapper = mountSubject();
      await nextTick();

      // The stub's DataTable auto-fires a row-click for the first clickable
      // (non-full-width) row on mount — that's the container row itself, not
      // this test's concern, so the assertions below compare call counts
      // rather than asserting zero calls.
      const callsAfterMount = spies.selectContainer.mock.calls.length;

      const dependencyRow = wrapper.find('[data-test="container-dependency-row"]');
      expect(dependencyRow.exists()).toBe(true);
      await dependencyRow.trigger('click');
      expect(spies.selectContainer.mock.calls.length).toBe(callsAfterMount);

      await rowByName(wrapper, 'web')
        .find('[data-test="container-dependency-toggle"]')
        .trigger('click');
      expect(spies.selectContainer.mock.calls.length).toBe(callsAfterMount);
    });

    it('wires the dependency row update-group event to confirmDependencyGroupUpdate', async () => {
      useDependencyGraph().graph.value = {
        nodes: [
          { id: 'c-web', name: 'web', displayName: 'web' },
          { id: 'c-db', name: 'db', displayName: 'db' },
          { id: 'c-cache', name: 'cache', displayName: 'cache' },
        ],
        edges: [
          { from: 'c-web', to: 'c-db', action: 'update', source: 'label' },
          { from: 'c-web', to: 'c-cache', action: 'update', source: 'label' },
        ],
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
      useDependencyGraph().toggleExpanded('c-web');
      const web = makeContainer({ id: 'c-web', name: 'web', dependencyCount: 2 });
      const { context, spies } = makeContext();
      context.filteredContainers.value = [web];
      context.displayContainers.value = [web];
      context.renderGroups.value = [
        {
          key: '__flat__',
          name: null,
          containers: [web],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;

      const wrapper = mountSubject();
      await nextTick();

      const updateGroupButton = wrapper.find('[data-test="container-dependency-update-group"]');
      expect(updateGroupButton.exists()).toBe(true);
      await updateGroupButton.trigger('click');

      expect(spies.confirmDependencyGroupUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-web', name: 'web' }),
        new Set(['c-web']),
      );
    });
  });

  describe('container selection (roadmap 6.1.1)', () => {
    it('toggles selection on checkbox click and stops row-click propagation', async () => {
      const alpha = makeContainer({ id: 'c-alpha', name: 'alpha' });
      const beta = makeContainer({ id: 'c-beta', name: 'beta' });
      const { context, spies } = makeContext();
      context.filteredContainers.value = [alpha, beta];
      context.displayContainers.value = [alpha, beta];
      mocked.context = context;

      const wrapper = mountSubject();
      await nextTick();
      spies.selectContainer.mockClear();

      expect(wrapper.find('.inventory-icon [data-test="container-select-all"]').exists()).toBe(
        true,
      );
      expect(
        rowByName(wrapper, 'alpha').find('.inventory-icon [data-test="container-select"]').exists(),
      ).toBe(true);
      const checkbox = rowByName(wrapper, 'alpha').find('[data-test="container-select"]');
      expect(checkbox.exists()).toBe(true);
      expect((checkbox.element as HTMLInputElement).checked).toBe(false);

      await checkbox.trigger('click');

      expect(useContainerSelection().isSelected('c-alpha')).toBe(true);
      expect(spies.selectContainer).not.toHaveBeenCalled();
    });

    it('stops the keydown from reaching the row when a key is pressed on the checkbox', async () => {
      const alpha = makeContainer({ id: 'c-alpha', name: 'alpha' });
      const beta = makeContainer({ id: 'c-beta', name: 'beta' });
      const { context } = makeContext();
      context.filteredContainers.value = [alpha, beta];
      context.displayContainers.value = [alpha, beta];
      mocked.context = context;

      const wrapper = mountSubject();
      await nextTick();

      const row = rowByName(wrapper, 'alpha');
      const rowKeydownSpy = vi.fn();
      row.element.addEventListener('keydown', rowKeydownSpy);

      const checkbox = row.find('[data-test="container-select"]');
      checkbox.element.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }),
      );

      expect(rowKeydownSpy).not.toHaveBeenCalled();

      // Escape still has to get through, or the open detail panel can't be closed from here.
      checkbox.element.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      expect(rowKeydownSpy).toHaveBeenCalledOnce();
    });

    it('renders the checkbox in the card header and toggles selection without selecting the card', async () => {
      const alpha = makeContainer({ id: 'c-alpha', name: 'alpha' });
      const { wrapper, spies } = await mountCardsWithContainers([alpha]);
      spies.selectContainer.mockClear();

      const card = cardByName(wrapper, 'alpha');
      const checkbox = card.find('[data-test="container-select"]');
      expect(checkbox.exists()).toBe(true);
      expect((checkbox.element as HTMLInputElement).checked).toBe(false);

      await checkbox.trigger('click');

      expect(useContainerSelection().isSelected('c-alpha')).toBe(true);
      expect(spies.selectContainer).not.toHaveBeenCalled();
    });

    it('does not render the row checkbox or the select-all header when actions are disabled', () => {
      const alpha = makeContainer({ id: 'c-alpha', name: 'alpha' });
      const { context } = makeContext();
      context.filteredContainers.value = [alpha];
      context.displayContainers.value = [alpha];
      context.containerActionsEnabled.value = false;
      mocked.context = context;

      const wrapper = mountSubject();

      expect(rowByName(wrapper, 'alpha').find('[data-test="container-select"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="container-select-all"]').exists()).toBe(false);
    });

    it('selects then clears all visible containers from the header checkbox', async () => {
      const alpha = makeContainer({ id: 'c-alpha', name: 'alpha' });
      const beta = makeContainer({ id: 'c-beta', name: 'beta' });
      const { context } = makeContext();
      context.filteredContainers.value = [alpha, beta];
      context.displayContainers.value = [alpha, beta];
      mocked.context = context;

      const wrapper = mountSubject();
      const selectAll = wrapper.find('[data-test="container-select-all"]');
      expect(selectAll.exists()).toBe(true);
      expect((selectAll.element as HTMLInputElement).checked).toBe(false);

      await selectAll.trigger('click');

      expect(useContainerSelection().isSelected('c-alpha')).toBe(true);
      expect(useContainerSelection().isSelected('c-beta')).toBe(true);
      await nextTick();
      expect((selectAll.element as HTMLInputElement).checked).toBe(true);

      await selectAll.trigger('click');

      expect(useContainerSelection().isSelected('c-alpha')).toBe(false);
      expect(useContainerSelection().isSelected('c-beta')).toBe(false);
    });

    it('sets indeterminate on the header checkbox when only some visible rows are selected', async () => {
      const alpha = makeContainer({ id: 'c-alpha', name: 'alpha' });
      const beta = makeContainer({ id: 'c-beta', name: 'beta' });
      const { context } = makeContext();
      context.filteredContainers.value = [alpha, beta];
      context.displayContainers.value = [alpha, beta];
      mocked.context = context;

      const wrapper = mountSubject();
      useContainerSelection().toggle('c-alpha');
      await nextTick();

      const selectAll = wrapper.find('[data-test="container-select-all"]')
        .element as HTMLInputElement;
      expect(selectAll.indeterminate).toBe(true);
      expect(selectAll.checked).toBe(false);
    });

    it('prunes the selection to the currently visible containers when the filter changes', async () => {
      const alpha = makeContainer({ id: 'c-alpha', name: 'alpha' });
      const beta = makeContainer({ id: 'c-beta', name: 'beta' });
      const { context } = makeContext();
      context.filteredContainers.value = [alpha, beta];
      context.displayContainers.value = [alpha, beta];
      mocked.context = context;

      mountSubject();
      useContainerSelection().toggle('c-beta');
      expect(useContainerSelection().isSelected('c-beta')).toBe(true);

      context.filteredContainers.value = [alpha];
      await nextTick();

      expect(useContainerSelection().isSelected('c-beta')).toBe(false);
    });
  });
  describe('dependency view (#219)', () => {
    function setupDependencyView(
      options: { rootInList?: boolean; graph?: Partial<DependencyGraph> } = {},
    ) {
      useDependencyGraph().graph.value = {
        nodes: [
          { id: 'c-db', name: 'db', displayName: 'db' },
          { id: 'c-web', name: 'web', displayName: 'web' },
          { id: 'c-job', name: 'job', displayName: 'job' },
        ],
        edges: [{ from: 'c-web', to: 'c-db', action: 'update', source: 'label' }],
        cycles: [['c-job', 'c-job']],
        unresolved: [{ nodeId: 'c-job', missingTarget: 'queue' }],
        crossHostIgnored: [],
        ...options.graph,
      };
      const db = makeContainer({
        id: 'c-db',
        name: 'db',
        newTag: '2.0.0',
        dependentCount: 1,
      });
      const web = makeContainer({ id: 'c-web', name: 'web', dependencyCount: 1 });
      const job = makeContainer({ id: 'c-job', name: 'job' });
      const { context, spies } = makeContext();
      context.groupByDependency.value = true;
      const containers = [db, web, job];
      context.filteredContainers.value = containers;
      context.displayContainers.value = containers;
      context.renderGroups.value = [
        {
          key: 'dependency:c-db',
          name: 'db',
          containers: [db, web],
          containerCount: 2,
          updatesAvailable: 1,
          updatableCount: 1,
          dependencyRootId: options.rootInList === false ? 'c-missing' : 'c-db',
          dependencyDepths: { 'c-db': 0, 'c-web': 1 },
        },
        {
          key: '__ungrouped__',
          name: null,
          containers: [job],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      mocked.context = context;
      return { context, spies };
    }

    it('renders group headers and indents dependents under their parent', async () => {
      setupDependencyView();

      const wrapper = mountSubject();
      await nextTick();

      expect(wrapper.find('[data-test="group-header-update-all-sticky"]').exists()).toBe(true);
      const dbCell = rowByName(wrapper, 'db').get('[data-test="container-name-cell"]');
      const webCell = rowByName(wrapper, 'web').get('[data-test="container-name-cell"]');
      expect(dbCell.attributes('style') ?? '').not.toContain('padding-inline-start');
      expect(webCell.attributes('style')).toContain('padding-inline-start: 1.25rem');
    });

    it('shows dependency and dependent count badges, cycle and unresolved markers', async () => {
      setupDependencyView();

      const wrapper = mountSubject();
      await nextTick();

      expect(rowByName(wrapper, 'web').get('[data-test="container-dependency-count"]').text()).toBe(
        'Depends on 1',
      );
      expect(rowByName(wrapper, 'db').get('[data-test="container-dependent-count"]').text()).toBe(
        'Required by 1',
      );
      expect(
        rowByName(wrapper, 'db').find('[data-test="container-dependency-count"]').exists(),
      ).toBe(false);
      expect(rowByName(wrapper, 'job').get('[data-test="container-cycle-badge"]').exists()).toBe(
        true,
      );
      expect(rowByName(wrapper, 'job').get('[data-test="container-unresolved-badge"]').text()).toBe(
        'Missing dependency: queue',
      );
      expect(rowByName(wrapper, 'web').find('[data-test="container-cycle-badge"]').exists()).toBe(
        false,
      );
      expect(
        rowByName(wrapper, 'web').find('[data-test="container-unresolved-badge"]').exists(),
      ).toBe(false);
    });

    it('shows an ambiguous-reference badge only on the container that declares it', async () => {
      setupDependencyView({
        graph: {
          ambiguous: [{ nodeId: 'c-web', target: 'edge-1:db', candidateIds: ['x', 'y'] }],
        },
      });

      const wrapper = mountSubject();
      await nextTick();

      expect(rowByName(wrapper, 'web').get('[data-test="container-ambiguous-badge"]').text()).toBe(
        'Ambiguous dependency: edge-1:db matches more than one container on that host, so it is skipped. Give the containers distinct names so it matches exactly one.',
      );
      expect(
        rowByName(wrapper, 'db').find('[data-test="container-ambiguous-badge"]').exists(),
      ).toBe(false);
    });

    it('refreshes cross-host labels and warnings in the expanded dependency row', async () => {
      const { graph } = useDependencyGraph();
      const nodes = [
        { id: 'c-db', name: 'db', displayName: 'database', agent: 'edge-2' },
        { id: 'c-web', name: 'web', displayName: 'web', agent: 'edge-1' },
      ];
      const dependency: DependencyGraph['edges'][number] = {
        from: 'c-web',
        to: 'c-db',
        action: 'update',
        source: 'label',
        crossHost: true,
      };
      setupDependencyView({
        graph: {
          nodes,
          edges: [dependency, { ...dependency, from: 'c-db', to: 'c-web' }],
          cycles: [['c-web', 'c-db', 'c-web']],
          ambiguous: [{ nodeId: 'c-web', target: 'edge-2:cache', candidateIds: ['x', 'y'] }],
        },
      });

      const wrapper = mountSubject();
      await rowByName(wrapper, 'web')
        .get('[data-test="container-dependency-toggle"]')
        .trigger('click');

      const row = () => wrapper.get('[data-test="container-dependency-row"]');
      expect(row().get('[data-test="container-dependency-parents"]').text()).toContain(
        'database @ edge-2',
      );
      expect(row().get('[data-test="container-dependency-ambiguous"]').text()).toContain(
        'edge-2:cache',
      );
      expect(row().get('[data-test="container-dependency-cycle"]').text()).toContain(
        'Part of a dependency cycle',
      );

      graph.value = {
        nodes: nodes.map((node) => ({ ...node, agent: 'edge-1' })),
        edges: [{ ...dependency, crossHost: false }],
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
      await nextTick();

      const parents = row().get('[data-test="container-dependency-parents"]').text();
      expect(parents).toContain('database');
      expect(parents).not.toContain('@');
      expect(row().find('[data-test="container-dependency-ambiguous"]').exists()).toBe(false);
      expect(row().find('[data-test="container-dependency-cycle"]').exists()).toBe(false);
    });

    it('routes the group Update All through the dependency chain confirmation', async () => {
      const { spies } = setupDependencyView();

      const wrapper = mountSubject();
      await nextTick();

      const updateAll = wrapper
        .findAll('button')
        .find((button) => button.text().includes('Update all'));
      await updateAll!.trigger('click');

      expect(spies.confirmDependencyGroupUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-db', name: 'db' }),
        new Set(['c-db', 'c-web', 'c-job']),
      );
      expect(spies.updateAllInGroup).not.toHaveBeenCalled();
    });

    it('falls back to the plain bulk update when the anchor container is not in the group', async () => {
      const { spies } = setupDependencyView({ rootInList: false });

      const wrapper = mountSubject();
      await nextTick();

      const updateAll = wrapper
        .findAll('button')
        .find((button) => button.text().includes('Update all'));
      await updateAll!.trigger('click');

      expect(spies.confirmDependencyGroupUpdate).not.toHaveBeenCalled();
      expect(spies.updateAllInGroup).toHaveBeenCalled();
    });
  });
});
