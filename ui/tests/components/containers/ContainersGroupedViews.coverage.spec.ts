import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, nextTick, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import CopyableTag from '@/components/CopyableTag.vue';
import ContainersGroupedViews from '@/components/containers/ContainersGroupedViews.vue';
import DataTable from '@/components/DataTable.vue';
import {
  resetContainerSelectionState,
  useContainerSelection,
} from '@/composables/useContainerSelection';
import { resetDependencyGraphState } from '@/composables/useDependencyGraph';
import { useUpdateBatches } from '@/composables/useUpdateBatches';
import { useEventStreamStore } from '@/stores/eventStream';
import type { Container } from '@/types/container';
import { mountWithPlugins } from '../../helpers/mount';
import { seedOperation } from '../../helpers/operations';

const mocked = vi.hoisted(() => ({
  context: null as any,
  hideSoftBlocker: false,
}));

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => mocked.context,
}));

// Lets one test reach the "soft state but no soft blocker" fallback, which the real
// eligibility helpers can never produce (state 'soft' is derived from the same blockers).
vi.mock('@/utils/update-eligibility', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/update-eligibility')>();
  return {
    ...actual,
    getPrimarySoftBlocker: (eligibility: any) =>
      mocked.hideSoftBlocker ? undefined : actual.getPrimarySoftBlocker(eligibility),
  };
});

const DataTableStub = defineComponent({
  props: ['rows', 'rowKey', 'fullWidthRow'],
  template: `
    <div class="data-table-stub">
      <div v-for="row in rows" :key="typeof rowKey === 'function' ? rowKey(row) : row.id">
        <div v-if="typeof fullWidthRow === 'function' && fullWidthRow(row)" class="full-row-stub">
          <slot name="full-row" :row="row" />
        </div>
        <div v-else class="table-row-stub">
          <slot name="cell-icon" :row="row" />
          <slot name="cell-name" :row="row" />
          <slot name="cell-version" :row="row" />
          <slot name="cell-kind" :row="row" />
          <slot name="cell-status" :row="row" />
          <slot name="cell-ports" :row="row" />
          <slot name="actions" :row="row" />
        </div>
      </div>
    </div>
  `,
});

type FixtureOperation = { id: string; status: string; phase: string; updatedAt: string };
const fixtureOperations = new Map<string, FixtureOperation>();

function makeContainer(overrides: Record<string, any> = {}): Container {
  return {
    id: 'c-1',
    identityKey: overrides.id ?? 'c-1',
    name: 'alpha',
    image: 'nginx',
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    status: 'running',
    registry: 'dockerhub',
    registryName: '',
    registryUrl: '',
    updateKind: null,
    bouncer: 'safe',
    server: 'local-main',
    isDigestPinned: false,
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  } as Container;
}

function softBlocked(overrides: Record<string, any> = {}) {
  return makeContainer({
    newTag: '2.0.0',
    updateKind: 'major',
    updateEligibility: {
      eligible: false,
      evaluatedAt: '2026-12-01T00:00:00Z',
      blockers: [{ reason: 'snoozed', severity: 'soft', actionable: false, message: 'Snoozed' }],
    },
    ...overrides,
  });
}

function hardBlocked(overrides: Record<string, any> = {}) {
  return makeContainer({
    newTag: '2.0.0',
    updateKind: 'major',
    updateEligibility: {
      eligible: false,
      evaluatedAt: '2026-12-01T00:00:00Z',
      blockers: [
        { reason: 'security-scan-blocked', severity: 'hard', actionable: false, message: 'Hard' },
      ],
    },
    ...overrides,
  });
}

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;

function makeContext(overrides: Record<string, unknown> = {}) {
  const filteredContainers = ref<Container[]>([]);
  const renderGroups = ref<any[]>([]);
  const containerActionsEnabled = ref(true);
  const actionInProgress = ref(new Map<string, 'update' | 'scan' | 'lifecycle' | 'delete'>());
  const groupUpdateQueue = ref(new Set<string>());
  const containerViewMode = ref<'table' | 'cards'>('table');
  const hiddenColumnKeys = ref<string[]>([]);
  const tableActionStyle = ref<'icons' | 'buttons'>('icons');
  const openActionsMenu = ref<string | null>(null);
  const displayContainers = ref<Container[]>([]);
  const activeFilterCount = ref(0);
  const filterSearch = ref('');

  const policyMap: Record<string, any> = {
    zeta: {
      snoozed: false,
      skipped: false,
      maturityBlocked: true,
      liftableAt: new Date(Date.now() + 3 * 60 * 60_000 + 30_000).toISOString(),
    },
  };

  const spies = {
    toggleActionsMenu: vi.fn((key: string) => {
      openActionsMenu.value = key;
    }),
    closeActionsMenu: vi.fn(() => {
      openActionsMenu.value = null;
    }),
    selectContainer: vi.fn(),
    confirmUpdate: vi.fn(),
    confirmStop: vi.fn(),
    startContainer: vi.fn(),
    cancelUpdate: vi.fn(),
    clearFilters: vi.fn(),
  };

  const context = {
    filteredContainers,
    renderGroups,
    groupByStack: ref(false),
    groupByDependency: ref(false),
    containerViewMode,
    containerCardReflowForced: ref(false),
    toggleGroupCollapse: vi.fn(),
    collapsedGroups: ref(new Set<string>()),
    containerActionsEnabled,
    containerActionsDisabledReason: ref('Actions disabled by server configuration'),
    isContainerUpdateInProgress: (target: { id?: string }) =>
      fixtureOperations.get(target.id ?? '')?.status === 'in-progress' ||
      actionInProgress.value.get(target.id ?? '') === 'update',
    isContainerUpdateQueued: (target: { id?: string }) =>
      fixtureOperations.get(target.id ?? '')?.status === 'queued' ||
      groupUpdateQueue.value.has(target.id ?? ''),
    isContainerScanInProgress: (target: { id?: string }) =>
      actionInProgress.value.get(target.id ?? '') === 'scan',
    // A lifecycle action (stop, restart) locks the row without being an update, which is the
    // only way a soft-blocked row can be locked while still showing the soft Update control.
    isContainerRowLocked: (target: { id?: string }) =>
      fixtureOperations.get(target.id ?? '')?.status === 'in-progress' ||
      actionInProgress.value.get(target.id ?? '') === 'update' ||
      actionInProgress.value.get(target.id ?? '') === 'lifecycle' ||
      fixtureOperations.get(target.id ?? '')?.status === 'queued' ||
      groupUpdateQueue.value.has(target.id ?? ''),
    updateAllInGroup: vi.fn(),
    tt: (label: string) => ({ value: label, showDelay: 400 }),
    tableColumns: ref([
      { key: 'icon', label: '', align: 'text-center' },
      { key: 'name', label: 'Container', align: 'text-left' },
    ]),
    hiddenColumnKeys,
    containerSortKey: ref('name'),
    containerSortAsc: ref(true),
    selectedContainer: ref(null),
    isCompact: ref(false),
    selectContainer: spies.selectContainer,
    activeDetailTab: ref('overview'),
    tableActionStyle,
    openActionsMenu,
    toggleActionsMenu: spies.toggleActionsMenu,
    openContainerGroupDialog: vi.fn(),
    cancelUpdate: spies.cancelUpdate,
    confirmUpdate: spies.confirmUpdate,
    confirmStop: spies.confirmStop,
    startContainer: spies.startContainer,
    confirmRestart: vi.fn(),
    recheckContainer: vi.fn(),
    scanContainer: vi.fn(),
    confirmForceUpdate: vi.fn(),
    confirmDependencyGroupUpdate: vi.fn(),
    skipUpdate: vi.fn(),
    closeActionsMenu: spies.closeActionsMenu,
    confirmDelete: vi.fn(),
    displayContainers,
    actionsMenuStyle: ref({ position: 'fixed', top: '10px', right: '10px' }),
    updateKindColor: () => ({ bg: '#0b5', text: '#052' }),
    hasRegistryError: (c: Container) => Boolean(c.registryError?.trim()),
    registryErrorTooltip: () => 'Registry error',
    containerPolicyTooltip: (target: { name?: string }, kind: string) => `${target.name}-${kind}`,
    getContainerListPolicyState: (target: { name?: string }) =>
      policyMap[target.name ?? ''] ?? { snoozed: false, skipped: false, maturityBlocked: false },
    parseServer: (server: string) => ({ name: server, env: null }),
    registryLabel: (registry: string) => registry,
    activeFilterCount,
    filterSearch,
    containers: ref<Container[]>([]),
    clearFilters: spies.clearFilters,
  } as any;
  Object.assign(context, overrides);

  return {
    context,
    spies,
    refs: {
      filteredContainers,
      renderGroups,
      containerViewMode,
      tableActionStyle,
      openActionsMenu,
      displayContainers,
      activeFilterCount,
      filterSearch,
      containerActionsEnabled,
      actionInProgress,
      groupUpdateQueue,
      hiddenColumnKeys,
    },
  };
}

function setup(containers: Container[], overrides: Record<string, unknown> = {}) {
  const built = makeContext(overrides);
  built.refs.filteredContainers.value = containers;
  built.refs.displayContainers.value = containers;
  built.refs.renderGroups.value = [
    {
      key: '__flat__',
      name: null,
      containers,
      containerCount: containers.length,
      updatesAvailable: containers.filter((c) => c.newTag).length,
      updatableCount: containers.filter((c) => c.newTag).length,
    },
  ];
  mocked.context = built.context;
  return built;
}

const emptyStateStub = {
  props: ['showClear'],
  template:
    '<div class="empty-state-stub"><button v-if="showClear" class="empty-clear" @click="$emit(\'clear\')">clear</button></div>',
};

let activeWrapper: ReturnType<typeof mountWithPlugins> | null = null;

function mountTable() {
  const wrapper = mountWithPlugins(ContainersGroupedViews, {
    global: { stubs: { DataTable: DataTableStub, EmptyState: emptyStateStub, Teleport: true } },
  });
  activeWrapper = wrapper as any;
  return wrapper;
}

let restoreClientWidth: (() => void) | null = null;

function mockClientWidth(width: number) {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  restoreClientWidth = () => {
    if (original) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', original);
    } else {
      delete (HTMLElement.prototype as any).clientWidth;
    }
    restoreClientWidth = null;
  };
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => width,
  });
}

async function mountCards(
  containers: Container[],
  overrides: Record<string, unknown> = {},
  mode: 'cards' | 'table' = 'cards',
) {
  const built = setup(containers, overrides);
  built.refs.containerViewMode.value = mode;
  mockClientWidth(800);
  const wrapper = mountWithPlugins(ContainersGroupedViews, {
    global: {
      components: { CopyableTag, DataTable },
      stubs: { EmptyState: emptyStateStub, Teleport: true },
    },
  });
  activeWrapper = wrapper as any;
  await nextTick();
  return { wrapper, ...built };
}

function rowByName(wrapper: any, name: string) {
  const row = wrapper
    .findAll('.table-row-stub')
    .find((candidate: any) => candidate.text().includes(name));
  expect(row).toBeDefined();
  return row!;
}

function cardByName(wrapper: any, name: string) {
  const card = wrapper
    .findAll('[data-test="dd-card"]')
    .find((candidate: any) => candidate.text().includes(name));
  expect(card).toBeDefined();
  return card!;
}

function buttonWithIcon(scope: any, icon: string) {
  const button = scope
    .findAll('button')
    .find((candidate: any) => candidate.find(`[data-icon="${icon}"]`).exists());
  expect(button).toBeDefined();
  return button!;
}

const VERSION_LAYOUT_NAMES = [
  'aaa-digest-pinned',
  'bbb-digest-insight',
  'ccc-digest-plain',
  'ddd-new-tag',
  'eee-insight-only',
  'fff-plain',
];

// One container per branch of the version cell and the card body.
function versionLayouts() {
  return [
    makeContainer({
      id: 'c-v1',
      name: 'aaa-digest-pinned',
      currentTag: DIGEST_A,
      isDigestPinned: true,
      updateKind: 'digest',
      currentDigest: DIGEST_A,
      newDigest: DIGEST_B,
      tagPinGated: true,
    }),
    makeContainer({
      id: 'c-v2',
      name: 'bbb-digest-insight',
      currentTag: 'v1.13.3',
      updateKind: 'digest',
      currentDigest: DIGEST_A,
      newDigest: DIGEST_B,
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
      noUpdateReason: 'Digest watching is off',
      tagPinGated: true,
    }),
    makeContainer({
      id: 'c-v3',
      name: 'ccc-digest-plain',
      currentTag: 'latest',
      updateKind: 'digest',
      currentDigest: DIGEST_A,
      newDigest: DIGEST_B,
      tagPinGated: true,
    }),
    makeContainer({
      id: 'c-v4',
      name: 'ddd-new-tag',
      currentTag: '1.0.0',
      newTag: '1.1.0',
      updateKind: 'minor',
      tagPinGated: true,
    }),
    makeContainer({
      id: 'c-v5',
      name: 'eee-insight-only',
      currentTag: 'v1.13.3',
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
      noUpdateReason: 'Digest watching is off',
      tagPinGated: true,
    }),
    makeContainer({ id: 'c-v6', name: 'fff-plain', currentTag: '3.0.0' }),
  ];
}

const pinia = createPinia();
const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

describe('ContainersGroupedViews coverage', () => {
  beforeEach(() => {
    setActivePinia(pinia);
    fixtureOperations.clear();
    vi.clearAllMocks();
    mocked.hideSoftBlocker = false;
    useUpdateBatches().batches.value = new Map();
    resetDependencyGraphState();
    resetContainerSelectionState();
  });

  afterEach(() => {
    if (activeWrapper) {
      try {
        activeWrapper.unmount();
      } catch {
        // Already unmounted by the test.
      }
      activeWrapper = null;
    }
    restoreClientWidth?.();
  });

  describe('actions menu', () => {
    it('renders no menu when the open id matches no displayed container', async () => {
      const { refs } = setup([makeContainer({ id: 'c-known', name: 'known' })]);
      refs.openActionsMenu.value = 'c-unknown';
      const wrapper = mountTable();
      await nextTick();

      expect(wrapper.text()).not.toContain(t('containerComponents.groupedViews.deleteAction'));
      expect((wrapper.vm as any).openActionsContainer).toBeNull();
      expect((wrapper.vm as any).openActionsContainerHasResources).toBe(false);
    });

    it.each([
      ['a source repo', { sourceRepo: 'github.com/acme/app' }, true],
      ['a whitespace-only source repo', { sourceRepo: '   ' }, false],
      ['release notes', { releaseNotes: { title: 'v2', body: 'notes' } }, true],
      ['current release notes', { currentReleaseNotes: { title: 'v1', body: 'notes' } }, true],
      ['a release link', { releaseLink: 'https://example.test/releases/2' }, true],
      ['a whitespace-only release link', { releaseLink: '  ' }, false],
      ['a known registry', { registry: 'ghcr' }, true],
      ['nothing linkable', {}, false],
    ] as Array<[string, Record<string, unknown>, boolean]>)(
      'shows the hidden Resources block only when it has %s',
      async (_label, fields, shown) => {
        const container = makeContainer({
          id: 'c-res',
          name: 'resource',
          registry: 'custom',
          registryName: '',
          registryUrl: '',
          ...fields,
        });
        const { context, refs } = setup([container]);
        context.hiddenColumnKeys.value = ['links'];
        refs.openActionsMenu.value = container.id;
        const wrapper = mountTable();
        await nextTick();

        expect(wrapper.find('[data-test="actions-menu-resource-actions"]').exists()).toBe(shown);
      },
    );

    it('runs the plain Update action from the menu and closes it', async () => {
      const container = makeContainer({ id: 'c-menu-up', name: 'menu', newTag: '2.0.0' });
      const { refs, spies } = setup([container]);
      refs.openActionsMenu.value = container.id;
      const wrapper = mountTable();
      await nextTick();

      const update = wrapper
        .findAll('button')
        .find(
          (button) => button.text().trim() === t('containerComponents.groupedViews.updateAction'),
        );
      expect(update).toBeDefined();
      await update!.trigger('click');
      expect(spies.confirmUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-menu-up' }),
      );
      expect(spies.closeActionsMenu).toHaveBeenCalledTimes(1);
    });
  });

  describe('tooltip and label helpers', () => {
    it('falls back to the generic blocked tooltip for a hard blocker with no message', () => {
      setup([makeContainer()]);
      const vm = mountTable().vm as any;
      const legacy = {
        updateEligibility: {
          eligible: false,
          evaluatedAt: '2026-12-01T00:00:00Z',
          blockers: [{ reason: 'security-scan-blocked', severity: 'hard', actionable: false }],
        },
      };
      expect(vm.getUpdateHardBlockerMessage(legacy)).toBe(
        t('containerComponents.groupedViews.blockedTooltip'),
      );
      expect(vm.getUpdateHardBlockerMessage(hardBlocked())).toBe('Hard');
    });

    it('describes a bouncer-blocked update by its critical CVE count, or just the tag', () => {
      setup([makeContainer()]);
      const vm = mountTable().vm as any;

      expect(vm.blockedUpdateTooltip(hardBlocked())).toBe('Hard');
      expect(vm.blockedUpdateTooltip({})).toBe(
        t('containerComponents.groupedViews.blockedTag', { tag: 'update' }),
      );
      expect(vm.blockedUpdateTooltip({ newTag: '2.0.0', updateSecuritySummary: { high: 4 } })).toBe(
        t('containerComponents.groupedViews.blockedTag', { tag: '2.0.0' }),
      );
      expect(
        vm.blockedUpdateTooltip({ newTag: '2.0.0', updateSecuritySummary: { critical: 1 } }),
      ).toBe(
        t('containerComponents.groupedViews.blockedTagWithCriticals', { tag: '2.0.0', count: 1 }),
      );
      expect(
        vm.blockedUpdateTooltip({ newTag: '2.0.0', updateSecuritySummary: { critical: 3 } }),
      ).toBe(
        t('containerComponents.groupedViews.blockedTagWithCriticalsCVEs', {
          tag: '2.0.0',
          count: 3,
        }),
      );
    });

    it('uses the message-less manual-update tooltip when a soft state has no blocker to quote', () => {
      setup([makeContainer()]);
      const vm = mountTable().vm as any;
      const container = softBlocked();

      expect(vm.updateBtnTooltip(container)).toBe(
        t('containerComponents.groupedViews.manualUpdateOnlyWithMessage', { message: 'Snoozed' }),
      );
      mocked.hideSoftBlocker = true;
      expect(vm.updateBtnTooltip(container)).toBe(
        t('containerComponents.groupedViews.manualUpdateOnly'),
      );
    });

    it('returns an empty tooltip for a missing update insight', () => {
      setup([makeContainer()]);
      const vm = mountTable().vm as any;
      expect(vm.updateInsightTooltip(undefined)).toBe('');
      expect(vm.updateInsightTooltip({ tag: 'v9', kind: 'minor' })).toBe(
        t('containerComponents.updateInsight.tooltip', { tag: 'v9' }),
      );
    });

    it('picks a play or stop glyph for an idle container', () => {
      setup([makeContainer()]);
      const vm = mountTable().vm as any;
      expect(vm.getContainerStatusIcon(makeContainer({ status: 'running' }))).toBe('play');
      expect(vm.getContainerStatusIcon(makeContainer({ status: 'exited' }))).toBe('stop');
    });

    it('ignores row clicks that do not belong to a container row', () => {
      const { spies } = setup([makeContainer()]);
      const vm = mountTable().vm as any;
      vm.selectTableRow({ __rowType: 'group', __rowKey: 'group:x', group: {}, isFirst: true });
      expect(spies.selectContainer).not.toHaveBeenCalled();
    });
  });

  describe('status cell', () => {
    it('shows Unknown for a missing status and the raw text for an unrecognized one', () => {
      setup([
        makeContainer({ id: 'c-nostatus', name: 'nostatus', status: undefined }),
        makeContainer({ id: 'c-odd', name: 'oddity', status: 'weird-state' }),
      ]);
      const wrapper = mountTable();

      expect(
        rowByName(wrapper, 'nostatus').get('[data-test="container-runtime-status"]').text(),
      ).toBe(t('common.unknown'));
      expect(
        rowByName(wrapper, 'oddity').get('[data-test="container-runtime-status"]').text(),
      ).toBe('weird-state');
    });
  });

  describe('version cell pin glyph', () => {
    it('marks a pinned tag in every version-cell layout', () => {
      setup(versionLayouts());
      const wrapper = mountTable();

      for (const name of VERSION_LAYOUT_NAMES.slice(0, 5)) {
        expect(
          rowByName(wrapper, name).find('[data-test="container-tag-pinned-glyph"]').exists(),
        ).toBe(true);
      }
      expect(
        rowByName(wrapper, 'bbb-digest-insight')
          .find('[data-test="no-update-reason-badge"]')
          .exists(),
      ).toBe(true);
      expect(
        rowByName(wrapper, 'eee-insight-only')
          .find('[data-test="no-update-reason-badge"]')
          .exists(),
      ).toBe(true);
    });

    it('keeps clicks on copyable version tags from selecting the table row', async () => {
      const { wrapper, spies } = await mountCards(
        versionLayouts(),
        {
          tableColumns: ref([
            { key: 'icon', label: '', icon: true },
            { key: 'name', label: 'Container' },
            { key: 'version', label: 'Tag' },
          ]),
        },
        'table',
      );

      const tags = wrapper.findAllComponents(CopyableTag);
      expect(tags.length).toBeGreaterThanOrEqual(VERSION_LAYOUT_NAMES.length);
      for (const tag of tags) {
        await tag.trigger('click');
      }
      expect(spies.selectContainer).not.toHaveBeenCalled();
    });

    it('shows a dash for a container whose details carry no ports', () => {
      setup([
        makeContainer({ id: 'c-noports', name: 'noports', details: { startedAt: undefined } }),
      ]);
      const wrapper = mountTable();
      expect(rowByName(wrapper, 'noports').text()).toContain('—');
    });
  });

  describe('table actions', () => {
    it.each([
      ['ready', 'update', () => makeContainer({ newTag: '2.0.0' })],
      ['soft-blocked', 'lifecycle', () => softBlocked()],
    ] as Array<[string, 'update' | 'lifecycle', () => Container]>)(
      'dims and disables the %s update icon while its row is locked',
      (_state, action, build) => {
        const container = { ...build(), id: 'c-icon-lock', name: 'iconlock' } as Container;
        const { refs } = setup([container]);
        refs.actionInProgress.value = new Map([[container.id, action]]);
        const wrapper = mountTable();

        const update = buttonWithIcon(rowByName(wrapper, 'iconlock'), 'cloud-download');
        expect(update.classes()).toEqual(
          expect.arrayContaining(['opacity-50', 'cursor-not-allowed']),
        );
        expect(update.attributes('disabled')).toBeDefined();
      },
    );

    it.each([
      ['ready', 'update', () => makeContainer({ newTag: '2.0.0' })],
      ['soft-blocked', 'lifecycle', () => softBlocked()],
    ] as Array<[string, 'update' | 'lifecycle', () => Container]>)(
      'dims and disables the %s split button while its row is locked',
      (_state, action, build) => {
        const container = { ...build(), id: 'c-split-lock', name: 'splitlock' } as Container;
        const { refs } = setup([container]);
        refs.tableActionStyle.value = 'buttons';
        refs.actionInProgress.value = new Map([[container.id, action]]);
        const wrapper = mountTable();

        const split = rowByName(wrapper, 'splitlock').find('.opacity-50');
        expect(split.exists()).toBe(true);
        for (const button of split.findAll('button')) {
          expect(button.attributes('disabled')).toBeDefined();
        }
      },
    );

    it.each([
      ['ready', () => makeContainer({ newTag: '2.0.0' })],
      ['soft-blocked', () => softBlocked()],
    ] as Array<[string, () => Container]>)(
      'confirms the update and opens the menu from the %s split button',
      async (_state, build) => {
        const container = { ...build(), id: 'c-split-go', name: 'splitgo' } as Container;
        const { refs, spies } = setup([container]);
        refs.tableActionStyle.value = 'buttons';
        const wrapper = mountTable();

        const [primary, menu] = rowByName(wrapper, 'splitgo').findAll('button');
        await primary.trigger('click');
        expect(spies.confirmUpdate).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'c-split-go' }),
        );
        await menu.trigger('click');
        expect(spies.toggleActionsMenu).toHaveBeenCalledWith('c-split-go', expect.any(MouseEvent));
      },
    );

    it('keeps clicks on the disabled lock buttons from selecting the row', async () => {
      const blocked = hardBlocked({ id: 'c-lock-hard', name: 'lockhard' });
      const { refs, spies } = setup([blocked]);
      const wrapper = mountTable();

      const hardLock = buttonWithIcon(rowByName(wrapper, 'lockhard'), 'lock');
      (hardLock.element as HTMLButtonElement).disabled = false;
      await hardLock.trigger('click');

      refs.containerActionsEnabled.value = false;
      await nextTick();
      const actionsLock = buttonWithIcon(rowByName(wrapper, 'lockhard'), 'lock');
      (actionsLock.element as HTMLButtonElement).disabled = false;
      await actionsLock.trigger('click');

      expect(spies.selectContainer).not.toHaveBeenCalled();
      expect(spies.confirmUpdate).not.toHaveBeenCalled();
    });

    it('opens the actions menu from the blocked split button', async () => {
      const container = hardBlocked({ id: 'c-split-hard', name: 'splithard' });
      const { refs, spies } = setup([container]);
      refs.tableActionStyle.value = 'buttons';
      const wrapper = mountTable();

      const row = rowByName(wrapper, 'splithard');
      const [primary, menu] = row.findAll('button');
      expect(primary.attributes('disabled')).toBeDefined();
      await menu.trigger('click');
      expect(spies.toggleActionsMenu).toHaveBeenCalledWith('c-split-hard', expect.any(MouseEvent));
    });

    it('cancels a queued update from the button-style row', async () => {
      const container = makeContainer({ id: 'c-btn-cancel', name: 'btncancel', newTag: '2.0.0' });
      const { refs, spies } = setup([container]);
      refs.tableActionStyle.value = 'buttons';
      seedOperation(pinia, container, { operationId: 'op-btn-cancel', status: 'queued' });
      const wrapper = mountTable();

      const cancel = rowByName(wrapper, 'btncancel')
        .findAll('button')
        .find((button) =>
          button.text().includes(t('containerComponents.groupedViews.cancelButton')),
        );
      expect(cancel).toBeDefined();
      await cancel!.trigger('click');
      expect(spies.cancelUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-btn-cancel' }),
      );
    });
  });

  describe('empty state', () => {
    it('offers to clear a search-only filter even with no active filter chips', async () => {
      const { refs, spies } = setup([]);
      refs.filterSearch.value = 'nginx';
      const wrapper = mountTable();

      await wrapper.get('.empty-clear').trigger('click');
      expect(spies.clearFilters).toHaveBeenCalledTimes(1);
    });
  });

  describe('batch progress from SSE events', () => {
    function stackContext() {
      const c1 = makeContainer({ id: 'c-1', name: 'alpha' });
      const built = setup([c1]);
      built.refs.renderGroups.value = [
        {
          key: 'stack-a',
          name: 'stack-a',
          containers: [c1],
          containerCount: 1,
          updatesAvailable: 0,
          updatableCount: 0,
        },
      ];
      return built;
    }

    it.each(['update-applied', 'update-failed'] as const)(
      'ignores a %s event that carries no payload',
      async (type) => {
        stackContext();
        useUpdateBatches().captureBatch('stack-a', 1);
        mountTable();

        useEventStreamStore().publish(type);
        await nextTick();

        const batch = useUpdateBatches().getBatch('stack-a');
        expect(batch?.succeededCount).toBe(0);
        expect(batch?.failedCount).toBe(0);
      },
    );

    it('keeps one hold timer when a finished batch is re-evaluated before it clears', async () => {
      vi.useFakeTimers();
      try {
        const { refs } = stackContext();
        useUpdateBatches().captureBatch('stack-a', 1);
        mountTable();

        useEventStreamStore().publish('update-applied', { containerId: 'c-1' });
        await nextTick();
        const timersWithHold = vi.getTimerCount();

        refs.renderGroups.value = [...refs.renderGroups.value];
        await nextTick();
        expect(vi.getTimerCount()).toBe(timersWithHold);
        expect(useUpdateBatches().getBatch('stack-a')).toBeDefined();

        vi.advanceTimersByTime(1600);
        expect(useUpdateBatches().getBatch('stack-a')).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('card view', () => {
    it('shows the maturity countdown beside the header icon', async () => {
      const { wrapper } = await mountCards([makeContainer({ id: 'c-zeta', name: 'zeta' })]);
      const card = cardByName(wrapper, 'zeta');
      expect(card.get('[data-test="maturity-countdown-label"]').text()).not.toBe('');
    });

    it('keeps the no-update reason beside an insight on a digest-watched card', async () => {
      const { wrapper } = await mountCards([
        makeContainer({
          id: 'c-card-digest',
          name: 'digestcard',
          currentTag: 'v1.13.3',
          updateKind: 'digest',
          currentDigest: DIGEST_A,
          newDigest: DIGEST_B,
          updateInsight: { tag: 'v1.46.1', kind: 'minor' },
          noUpdateReason: 'Digest watching is off',
        }),
      ]);
      const card = cardByName(wrapper, 'digestcard');
      expect(card.text()).toContain('v1.46.1');
      expect(card.get('[data-test="no-update-reason-badge"]').attributes('aria-label')).toBe(
        'Digest watching is off',
      );
    });

    it('omits the ports row when the card has no port data', async () => {
      const { wrapper } = await mountCards([
        makeContainer({ id: 'c-card-noports', name: 'cardnoports', details: {} }),
      ]);
      expect(cardByName(wrapper, 'cardnoports').find('[data-icon="network"]').exists()).toBe(false);
    });

    it('replaces the action row with a disabled lock when container actions are off', async () => {
      const { wrapper, spies, refs } = await mountCards([
        makeContainer({ id: 'c-card-off', name: 'cardoff', newTag: '2.0.0' }),
      ]);
      refs.containerActionsEnabled.value = false;
      await nextTick();

      const card = cardByName(wrapper, 'cardoff');
      expect(card.text()).toContain(t('containerComponents.groupedViews.actionsDisabled'));
      const lock = buttonWithIcon(card, 'lock');
      expect(lock.attributes('disabled')).toBeDefined();
      (lock.element as HTMLButtonElement).disabled = false;
      await lock.trigger('click');
      expect(spies.selectContainer).not.toHaveBeenCalled();
      expect(spies.confirmUpdate).not.toHaveBeenCalled();
    });

    it('runs each card action and routes the cancel through the operations store', async () => {
      const ready = makeContainer({ id: 'c-card-ready', name: 'cardready', newTag: '2.0.0' });
      const soft = softBlocked({ id: 'c-card-soft', name: 'cardsoft' });
      const running = makeContainer({ id: 'c-card-run', name: 'cardrun' });
      const stopped = makeContainer({ id: 'c-card-stop', name: 'cardstop', status: 'exited' });
      const cancellable = makeContainer({ id: 'c-card-cancel', name: 'cardcancel' });
      seedOperation(pinia, cancellable, { operationId: 'op-card-cancel', status: 'queued' });
      const { wrapper, spies } = await mountCards([ready, soft, running, stopped, cancellable]);

      await buttonWithIcon(cardByName(wrapper, 'cardready'), 'cloud-download').trigger('click');
      await buttonWithIcon(cardByName(wrapper, 'cardsoft'), 'cloud-download').trigger('click');
      expect(spies.confirmUpdate).toHaveBeenCalledTimes(2);

      await buttonWithIcon(cardByName(wrapper, 'cardrun'), 'stop').trigger('click');
      expect(spies.confirmStop).toHaveBeenCalledWith(expect.objectContaining({ id: 'c-card-run' }));

      await buttonWithIcon(cardByName(wrapper, 'cardstop'), 'play').trigger('click');
      expect(spies.startContainer).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-card-stop' }),
      );

      await buttonWithIcon(cardByName(wrapper, 'cardcancel'), 'x').trigger('click');
      expect(spies.cancelUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-card-cancel' }),
      );
      expect(spies.selectContainer).not.toHaveBeenCalled();
    });

    it.each([
      ['update', 'cardlockready', () => makeContainer({ newTag: '2.0.0' }), 'cloud-download'],
      ['lifecycle', 'cardlocksoft', () => softBlocked(), 'cloud-download'],
      ['update', 'cardlockrun', () => makeContainer(), 'stop'],
      ['update', 'cardlockstop', () => makeContainer({ status: 'exited' }), 'play'],
    ] as Array<['update' | 'lifecycle', string, () => Container, string]>)(
      'dims the card action while its row is locked by %s (%s)',
      async (action, name, build, icon) => {
        const container = { ...build(), id: `c-${name}`, name } as Container;
        const { wrapper, refs } = await mountCards([container]);
        refs.actionInProgress.value = new Map([[container.id, action]]);
        await nextTick();

        const button = buttonWithIcon(cardByName(wrapper, name), icon);
        expect(button.classes()).toEqual(
          expect.arrayContaining(['opacity-50', 'cursor-not-allowed']),
        );
        expect(button.attributes('disabled')).toBeDefined();
      },
    );

    it('keeps clicks on the card hard-block lock and tags from selecting the card', async () => {
      const { wrapper, spies } = await mountCards([
        hardBlocked({ id: 'c-card-hard', name: 'cardhard' }),
        ...versionLayouts(),
      ]);

      const hardLock = buttonWithIcon(cardByName(wrapper, 'cardhard'), 'lock');
      (hardLock.element as HTMLButtonElement).disabled = false;
      await hardLock.trigger('click');

      for (const name of VERSION_LAYOUT_NAMES) {
        const tags = cardByName(wrapper, name).findAllComponents(CopyableTag);
        expect(tags.length).toBeGreaterThan(0);
        for (const tag of tags) {
          await tag.trigger('click');
        }
      }
      expect(spies.selectContainer).not.toHaveBeenCalled();
    });

    it('toggles selection once per card label click without opening the card', async () => {
      const id = 'c-card-label';
      const { wrapper, spies } = await mountCards([makeContainer({ id, name: 'cardlabel' })]);
      const card = cardByName(wrapper, 'cardlabel');
      const checkbox = card.get('[data-test="container-select"]').element as HTMLInputElement;
      const label = checkbox.labels!.item(0)!;
      const onCheckboxClick = vi.fn();
      checkbox.addEventListener('click', onCheckboxClick);
      const { selectedIds } = useContainerSelection();

      expect(checkbox.checked).toBe(false);
      label.click();
      await nextTick();

      expect(onCheckboxClick).toHaveBeenCalledTimes(1);
      expect(selectedIds.value).toEqual(new Set([id]));
      expect(checkbox.checked).toBe(true);
      expect(spies.selectContainer).not.toHaveBeenCalled();

      label.click();
      await nextTick();

      expect(onCheckboxClick).toHaveBeenCalledTimes(2);
      expect(selectedIds.value.size).toBe(0);
      expect(checkbox.checked).toBe(false);
      expect(spies.selectContainer).not.toHaveBeenCalled();

      await card.trigger('click');
      expect(spies.selectContainer).toHaveBeenCalledTimes(1);
    });

    it('does not let a key press on the card checkbox activate the card', async () => {
      const { wrapper, spies } = await mountCards([
        makeContainer({ id: 'c-card-key', name: 'cardkey' }),
      ]);
      const checkbox = cardByName(wrapper, 'cardkey').get('[data-test="container-select"]');

      await checkbox.trigger('keydown', { key: 'Enter' });
      expect(spies.selectContainer).not.toHaveBeenCalled();

      await cardByName(wrapper, 'cardkey').trigger('keydown', { key: 'Enter' });
      expect(spies.selectContainer).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['queued', 'cardqueued', { queued: true }, 'clock', false],
      ['scanning', 'cardscan', { scan: true }, 'spinner', true],
      ['updating', 'cardupdate', { update: true }, 'spinner', true],
      ['scanning and updating', 'cardscanupdate', { scan: true, update: true }, 'spinner', true],
      ['queued and updating', 'cardqueueupdate', { queued: true, update: true }, 'spinner', true],
      ['queued and scanning', 'cardqueuescan', { queued: true, scan: true }, 'spinner', true],
    ] as Array<[string, string, any, string, boolean]>)(
      'labels the %s card overlay and footer status',
      async (_label, name, state: any, overlayIcon, spins) => {
        const container = makeContainer({ id: `c-${name}`, name });
        if (state.update) {
          fixtureOperations.set(container.id, {
            id: `op-${name}`,
            status: 'in-progress',
            phase: 'pulling',
            updatedAt: '2026-12-01T00:00:00Z',
          });
        }
        const { wrapper, refs } = await mountCards([container]);
        if (state.scan) {
          refs.actionInProgress.value = new Map([[container.id, 'scan']]);
        }
        if (state.queued) {
          refs.groupUpdateQueue.value = new Set([container.id]);
        }
        await nextTick();

        const card = cardByName(wrapper, name);
        const overlay = card.get('.absolute.inset-0.z-10');
        expect(overlay.find(`[data-icon="${overlayIcon}"]`).exists()).toBe(true);
        expect(overlay.find('.dd-spin').exists()).toBe(spins);
        const footerStatus = card.get('[data-test="container-card-runtime-status"]');
        expect(footerStatus.find('.dd-spin').exists()).toBe(spins);
        // The overlay says Updating once an update is running; the footer still leads with the scan.
        if (state.scan && state.update && !state.queued) {
          expect(overlay.text()).toBe('Updating');
          expect(footerStatus.text()).toBe(t('containerComponents.groupedViews.statusScanning'));
        } else {
          expect(footerStatus.text()).toBe(overlay.text());
        }
      },
    );
  });
});
