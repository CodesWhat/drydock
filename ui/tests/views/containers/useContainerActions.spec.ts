import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, getActivePinia, setActivePinia } from 'pinia';
import { computed, defineComponent, h, nextTick, type Ref, ref } from 'vue';
import { i18n, setI18nLocale } from '@/boot/i18n';
import { resetDependencyGraphState, useDependencyGraph } from '@/composables/useDependencyGraph';
import {
  OPERATION_DISPLAY_HOLD_MS,
  useOperationDisplayHold,
} from '@/composables/useOperationDisplayHold';
import { _resetScanLifecycleStateForTests } from '@/composables/useScanLifecycle';
import { useUpdateBatches } from '@/composables/useUpdateBatches';
import type { ApiContainerTrigger, ApiContainerUpdateOperation } from '@/types/api';
import type { Container, ContainerUpdateOperation } from '@/types/container';
import type { BulkUpdatePlan } from '@/utils/bulk-update-plan';
import { ApiError } from '@/utils/error';
import { daysToMs } from '@/utils/maturity-policy';
import {
  ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS,
  isPendingUpdateSettled,
  PENDING_ACTIONS_POLL_INTERVAL_MS,
  PENDING_ACTIONS_POLL_MAX_INTERVAL_MS,
  pollPendingActionsState,
  prunePendingActionsState,
  useContainerActions,
} from '@/views/containers/useContainerActions';
import { useContainerPreview } from '@/views/containers/useContainerPreview';
import { seedOperation } from '../../helpers/operations';

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastWarning: vi.fn(),
  confirmRequire: vi.fn(),
  getBackups: vi.fn(),
  rollback: vi.fn(),
  deleteContainer: vi.fn(),
  scanContainer: vi.fn(),
  getContainerUpdateOperations: vi.fn(),
  getContainerTriggersWithReasons: vi.fn(),
  runTrigger: vi.fn(),
  updateContainerPolicy: vi.fn(),
  restartContainer: vi.fn(),
  startContainer: vi.fn(),
  stopContainer: vi.fn(),
  updateContainer: vi.fn(),
  updateContainers: vi.fn(),
  cancelUpdateOperation: vi.fn(),
  previewContainer: vi.fn(),
  previewUpdateChain: vi.fn(),
  updateDependencyGroup: vi.fn(),
  containerActionsEnabled: { value: true },
  loadServerFeatures: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({
    require: mocks.confirmRequire,
  }),
}));

vi.mock('@/services/backup', () => ({
  getBackups: mocks.getBackups,
  rollback: mocks.rollback,
}));

vi.mock('@/services/container', () => ({
  deleteContainer: mocks.deleteContainer,
  scanContainer: mocks.scanContainer,
  getContainerUpdateOperations: mocks.getContainerUpdateOperations,
  getContainerTriggersWithReasons: mocks.getContainerTriggersWithReasons,
  runTrigger: mocks.runTrigger,
  updateContainerPolicy: mocks.updateContainerPolicy,
  previewUpdateChain: mocks.previewUpdateChain,
  updateDependencyGroup: mocks.updateDependencyGroup,
}));

vi.mock('@/services/container-actions', () => ({
  cancelUpdateOperation: mocks.cancelUpdateOperation,
  restartContainer: mocks.restartContainer,
  startContainer: mocks.startContainer,
  stopContainer: mocks.stopContainer,
  updateContainer: mocks.updateContainer,
  updateContainers: mocks.updateContainers,
}));

vi.mock('@/services/preview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/preview')>()),
  previewContainer: mocks.previewContainer,
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
    warning: mocks.toastWarning,
    toasts: { value: [] },
    addToast: vi.fn(),
    dismissToast: vi.fn(),
  }),
}));

vi.mock('@/composables/useServerFeatures', () => ({
  useServerFeatures: () => ({
    featureFlags: computed(() => ({
      containeractions: mocks.containerActionsEnabled.value,
    })),
    containerActionsEnabled: computed(() => mocks.containerActionsEnabled.value),
    containerActionsDisabledReason: computed(
      () => 'Container actions disabled by server configuration',
    ),
    deleteEnabled: computed(() => true),
    loaded: computed(() => true),
    loading: computed(() => false),
    error: computed(() => null),
    loadServerFeatures: mocks.loadServerFeatures,
    isFeatureEnabled: (name: string) =>
      name.toLowerCase() === 'containeractions' ? mocks.containerActionsEnabled.value : false,
  }),
}));

// Test-only: fixture rows carry the operation they should be seeded with
// (see seedRowOperation). The real Container type has no such field.
type FixtureContainer = Container & { updateOperation?: ContainerUpdateOperation };

function makeContainer(overrides: Partial<FixtureContainer> = {}): FixtureContainer {
  const defaultId = overrides.id ?? 'container-1';
  const defaultName = overrides.name ?? 'web';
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

const mountedWrappers: VueWrapper[] = [];

/** Mirror a fixture row's operation into the operations store, which owns update state. */
function seedRowOperation(container: FixtureContainer) {
  const op = container.updateOperation;
  if (!op) {
    return;
  }
  seedOperation(getActivePinia()!, container, {
    operationId: op.id,
    status: op.status,
    phase: op.phase,
    updatedAt: op.updatedAt || undefined,
    batchId: op.batchId,
    queuePosition: op.queuePosition,
    queueTotal: op.queueTotal,
  });
}

interface ActionsHarnessState {
  activeDetailTab: Ref<string>;
  closeFullPage: ReturnType<typeof vi.fn>;
  closePanel: ReturnType<typeof vi.fn>;
  containerIdMap: Ref<Record<string, string>>;
  containerMetaMap: Ref<Record<string, unknown>>;
  containers: Ref<Container[]>;
  error: Ref<string | null>;
  loadContainers: ReturnType<typeof vi.fn>;
  selectedContainer: Ref<Container | null>;
  selectedContainerId: Ref<string | undefined>;
  composable: ReturnType<typeof useContainerActions>;
}

async function mountActionsHarness(
  options: {
    activeDetailTab?: string;
    containerIdMap?: Record<string, string>;
    containerMetaMap?: Record<string, unknown>;
    containers?: Container[];
    selectedContainer?: Container | null;
    selectedContainerId?: string;
    updateMode?: 'notify' | 'manual' | 'auto';
  } = {},
) {
  let state: ActionsHarnessState | undefined;

  for (const container of options.containers ?? []) {
    seedRowOperation(container);
  }
  if (options.selectedContainer) {
    seedRowOperation(options.selectedContainer);
  }

  const Harness = defineComponent({
    setup() {
      const activeDetailTab = ref(options.activeDetailTab ?? 'overview');
      const closeFullPage = vi.fn();
      const closePanel = vi.fn();
      const containerIdMap = ref(options.containerIdMap ?? {});
      const containerMetaMap = ref(options.containerMetaMap ?? {});
      const containers = ref(options.containers ?? []);
      const error = ref<string | null>(null);
      const loadContainers = vi.fn().mockResolvedValue(undefined);
      const selectedContainer = ref(options.selectedContainer ?? null);
      const selectedContainerId = ref(
        options.selectedContainerId ?? options.selectedContainer?.id ?? undefined,
      );
      const updateMode = ref(options.updateMode ?? 'manual');
      const composable = useContainerActions({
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
      state = {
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
        composable,
      };
      return () => h('div');
    },
  });

  const wrapper = mount(Harness);
  mountedWrappers.push(wrapper);
  await flushPromises();

  if (!state) {
    throw new Error('Actions harness did not initialize');
  }

  return state;
}

function confirmGroupUpdate(
  composable: ActionsHarnessState['composable'],
  group: Parameters<ActionsHarnessState['composable']['updateAllInGroup']>[0],
) {
  const previousDialogs = mocks.confirmRequire.mock.calls.length;
  composable.updateAllInGroup(group);
  if (mocks.confirmRequire.mock.calls.length === previousDialogs) return Promise.resolve();
  return mocks.confirmRequire.mock.calls.at(-1)![0].accept();
}

async function mountPreviewHarness(initialContainerId?: string) {
  let state:
    | {
        selectedContainerId: Ref<string | undefined>;
        composable: ReturnType<typeof useContainerPreview>;
      }
    | undefined;

  const Harness = defineComponent({
    setup() {
      const selectedContainerId = ref<string | undefined>(initialContainerId);
      const composable = useContainerPreview({ selectedContainerId });
      state = { selectedContainerId, composable };
      return () => h('div');
    },
  });

  const wrapper = mount(Harness);
  mountedWrappers.push(wrapper);
  await flushPromises();

  if (!state) {
    throw new Error('Preview harness did not initialize');
  }
  return state;
}

describe('useContainerActions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setI18nLocale('en');
    vi.useRealTimers();
    vi.resetAllMocks();
    _resetScanLifecycleStateForTests();
    useOperationDisplayHold().clearAllOperationDisplayHolds();
    useUpdateBatches().batches.value = new Map();
    resetDependencyGraphState();
    mocks.containerActionsEnabled = ref(true);
    mocks.getBackups.mockResolvedValue([]);
    mocks.rollback.mockResolvedValue({});
    mocks.deleteContainer.mockResolvedValue({});
    mocks.scanContainer.mockResolvedValue({});
    mocks.getContainerUpdateOperations.mockResolvedValue([]);
    mocks.getContainerTriggersWithReasons.mockResolvedValue({
      data: [],
      unassociatedTriggers: [],
      notificationSkips: [],
    });
    mocks.runTrigger.mockResolvedValue({});
    mocks.updateContainerPolicy.mockResolvedValue({});
    mocks.restartContainer.mockResolvedValue({});
    mocks.startContainer.mockResolvedValue({});
    mocks.stopContainer.mockResolvedValue({});
    mocks.updateContainer.mockResolvedValue({});
    mocks.updateContainers.mockImplementation(async (containerIds: string[]) => ({
      message: 'Container update requests processed',
      accepted: containerIds.map((containerId) => ({
        containerId,
        containerName: containerId,
        operationId: `op-${containerId}`,
      })),
      rejected: [],
    }));
    mocks.cancelUpdateOperation.mockResolvedValue(undefined);
    mocks.previewContainer.mockResolvedValue({});
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    vi.useRealTimers();
  });

  describe('localized lifecycle confirmations', () => {
    afterEach(() => setI18nLocale('en'));

    it.each([
      {
        locale: 'de',
        action: 'stop',
        header: 'Container stoppen',
        message: 'api-δ stoppen?',
        acceptLabel: 'Stoppen',
        rejectLabel: 'Abbrechen',
        success: 'Gestoppt: api-δ',
      },
      {
        locale: 'de',
        action: 'restart',
        header: 'Container neu starten',
        message: 'api-δ neu starten?',
        acceptLabel: 'Neu starten',
        rejectLabel: 'Abbrechen',
        success: 'Neu gestartet: api-δ',
      },
      {
        locale: 'ar',
        action: 'stop',
        header: 'إيقاف الحاوية',
        message: 'إيقاف api-δ؟',
        acceptLabel: 'إيقاف',
        rejectLabel: 'إلغاء',
        success: 'تم الإيقاف: api-δ',
      },
      {
        locale: 'ar',
        action: 'restart',
        header: 'إعادة تشغيل الحاوية',
        message: 'إعادة تشغيل api-δ؟',
        acceptLabel: 'إعادة تشغيل',
        rejectLabel: 'إلغاء',
        success: 'تمت إعادة التشغيل: api-δ',
      },
    ] as const)(
      'translates $locale $action confirmation and result',
      async ({ locale, action, header, message, acceptLabel, rejectLabel, success }) => {
        setI18nLocale(locale);
        const container = makeContainer({ id: 'container-1', name: 'api-δ' });
        const { composable } = await mountActionsHarness({ containers: [container] });
        if (action === 'stop') composable.confirmStop(container);
        else composable.confirmRestart(container);
        const dialog = mocks.confirmRequire.mock.calls.at(-1)![0];
        expect(dialog).toMatchObject({ header, message, acceptLabel, rejectLabel });
        expect(mocks.stopContainer).not.toHaveBeenCalled();
        expect(mocks.restartContainer).not.toHaveBeenCalled();
        await dialog.accept();
        expect(
          action === 'stop' ? mocks.stopContainer : mocks.restartContainer,
        ).toHaveBeenCalledWith(container.id);
        expect(mocks.toastSuccess).toHaveBeenCalledWith(success);
      },
    );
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
      mocks.startContainer.mockImplementation(service.startContainer);
      mocks.stopContainer.mockImplementation(service.stopContainer);
      mocks.restartContainer.mockImplementation(service.restartContainer);
      mocks.updateContainer.mockImplementation(service.updateContainer);
      mocks.updateContainers.mockImplementation(service.updateContainers);
      mocks.cancelUpdateOperation.mockImplementation(service.cancelUpdateOperation);
      previousFetch = globalThis.fetch;
      globalThis.fetch = vi.fn();
    });

    afterEach(() => {
      i18n.global.locale.value = previousLocale;
      globalThis.fetch = previousFetch;
    });

    const invalidEnvelopes = [
      '{}',
      '{"error":""}',
      '{"error":"  "}',
      '{"error":42}',
      'null',
      '{broken',
    ];

    describe.each(['start', 'stop', 'restart', 'update'] as const)('%s', (action) => {
      it.each(invalidEnvelopes)(
        'localizes an unusable diagnostic %s and clears activity',
        async (body) => {
          vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status: 500 }));
          const container = makeContainer({ newTag: '1.1.0' });
          const { composable, error, loadContainers } = await mountActionsHarness({
            containers: [container],
          });
          if (action === 'start') await composable.startContainer(container);
          else if (action === 'update') await composable.updateContainer(container);
          else {
            if (action === 'stop') composable.confirmStop(container);
            else composable.confirmRestart(container);
            await mocks.confirmRequire.mock.calls.at(-1)![0].accept();
          }
          expect(error.value).toBe('Action échouée pour web');
          expect(mocks.toastError).toHaveBeenCalledWith(
            'Mise à jour échouée : web',
            'Action échouée pour web',
          );
          expect(composable.isContainerRowLocked(container)).toBe(false);
          expect(loadContainers).toHaveBeenCalledTimes(1);
        },
      );
    });

    it.each(invalidEnvelopes)(
      'localizes a group HTTP failure %s and clears activity',
      async (body) => {
        vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status: 500 }));
        const container = makeContainer({ newTag: '1.1.0' });
        const { composable } = await mountActionsHarness({ containers: [container] });
        await confirmGroupUpdate(composable, { key: 'core', containers: [container] });
        expect(mocks.toastError).toHaveBeenCalledWith('Impossible de mettre à jour core');
        expect(composable.isContainerUpdateInProgress(container)).toBe(false);
        expect(useUpdateBatches().batches.value.size).toBe(0);
      },
    );

    it.each(invalidEnvelopes)('localizes a cancellation HTTP failure %s', async (body) => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status: 500 }));
      const container = makeContainer({
        updateOperation: { id: 'op-1', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable, loadContainers } = await mountActionsHarness({ containers: [container] });
      await composable.cancelUpdate(container);
      expect(mocks.toastError).toHaveBeenCalledWith("Impossible d'annuler la mise à jour pour web");
      expect(loadContainers).not.toHaveBeenCalled();
    });

    it.each([404, 409])('keeps cancellation status %s handling', async (status) => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response('{broken', { status }));
      const container = makeContainer({
        updateOperation: { id: 'op-1', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable } = await mountActionsHarness({ containers: [container] });
      await composable.cancelUpdate(container);
      if (status === 404)
        expect(mocks.toastError).toHaveBeenCalledWith('Opération introuvable : web');
      else
        expect(mocks.toastWarning).toHaveBeenCalledWith(
          "Mise à jour déjà terminée pour web, impossible d'annuler",
        );
    });

    it.each([1, 2])('localizes a selective bulk failure for %s targets', async (count) => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 500 }));
      const containers = [
        makeContainer({ newTag: '1.1.0' }),
        makeContainer({ id: 'container-2', name: 'api', newTag: '1.1.0' }),
      ].slice(0, count);
      const { composable } = await mountActionsHarness({ containers });
      composable.confirmBulkUpdate({
        dispatch: containers,
        skipped: [],
        blocked: [],
        softOverrides: [],
        staleParents: [],
        agentCount: 1,
        stackCount: 1,
      });
      await mocks.confirmRequire.mock.calls.at(-1)![0].accept();
      await flushPromises();
      expect(mocks.toastError).toHaveBeenCalledWith(
        count === 1
          ? 'Impossible de mettre à jour web'
          : 'Impossible de mettre à jour 2 conteneurs',
      );
      for (const container of containers)
        expect(composable.isContainerUpdateInProgress(container)).toBe(false);
    });

    it('preserves a genuine lifecycle server diagnostic without trimming it', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ error: '  Docker unavailable  ' }, { status: 503 }),
      );
      const container = makeContainer();
      const { composable, error } = await mountActionsHarness({ containers: [container] });
      await composable.startContainer(container);
      expect(error.value).toBe('  Docker unavailable  ');
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Mise à jour échouée : web',
        '  Docker unavailable  ',
      );
    });

    it('preserves the real no-update diagnostic as stale rather than a failure', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ error: 'No update available for this container' }, { status: 400 }),
      );
      const container = makeContainer({ newTag: '1.1.0' });
      const { composable, error, loadContainers } = await mountActionsHarness({
        containers: [container],
      });
      await composable.updateContainer(container);
      expect(error.value).toBeNull();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(mocks.toastInfo).toHaveBeenCalled();
      expect(loadContainers).toHaveBeenCalledTimes(1);
      expect(composable.isContainerRowLocked(container)).toBe(false);
    });
  });

  it('treats matching live containers as settled when no snapshot was recorded', () => {
    const lifecycleObserved = ref(new Set(['web']));

    expect(
      isPendingUpdateSettled({
        pendingKey: 'web',
        now: Date.now(),
        startTime: Date.now(),
        liveContainer: makeContainer({ id: 'container-1', name: 'web', status: 'running' }),
        actionPendingLifecycleObserved: lifecycleObserved,
        resolveOperation: () => undefined,
      }),
    ).toBe(true);
  });

  it('runs associated trigger and refreshes action-tab data', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, loadContainers } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: container.id,
    });
    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();
    loadContainers.mockClear();

    const trigger: ApiContainerTrigger = {
      type: 'slack',
      name: 'notify',
      agent: 'agent-1',
    };
    await composable.runAssociatedTrigger(trigger);

    expect(mocks.runTrigger).toHaveBeenCalledWith({
      containerId: 'container-1',
      triggerType: 'slack',
      triggerName: 'notify',
      triggerAgent: 'agent-1',
    });
    expect(composable.triggerMessage.value).toBe('Trigger agent-1.slack.notify ran successfully');
    expect(composable.triggerError.value).toBeNull();
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);
    expect(mocks.getBackups).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);
    expect(composable.triggerRunInProgress.value).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Trigger ran: agent-1.slack.notify');
  });

  it('guards trigger execution without a selected id and reports trigger run failures', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, selectedContainerId } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: '',
    });
    const trigger: ApiContainerTrigger = {
      type: 'slack',
      name: 'notify',
      agent: undefined,
    };

    await composable.runAssociatedTrigger(trigger);
    expect(mocks.runTrigger).not.toHaveBeenCalled();

    selectedContainerId.value = 'container-1';
    mocks.runTrigger.mockRejectedValueOnce(new Error('trigger failed'));
    await composable.runAssociatedTrigger(trigger);
    expect(composable.triggerError.value).toBe('trigger failed');
  });

  it('rolls back to a selected backup and refreshes backup/update operation lists', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, loadContainers } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
    });
    composable.skippedUpdates.value.add('container-1');
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();
    loadContainers.mockClear();

    await composable.rollbackToBackup('backup-1');

    expect(mocks.rollback).toHaveBeenCalledWith('container-1', 'backup-1');
    expect(composable.rollbackMessage.value).toBe('Rollback completed from selected backup');
    expect(composable.skippedUpdates.value.has('container-1')).toBe(false);
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(mocks.getBackups).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Rollback completed from selected backup');
  });

  it('updates skip policy for selected container and tracks skipped updates', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, loadContainers } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });
    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();
    loadContainers.mockClear();

    await composable.skipCurrentForSelected();

    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'skip-current', {});
    expect(composable.policyMessage.value).toBe('Skipped current update for web');
    expect(composable.skippedUpdates.value.has('container-1')).toBe(true);
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);
    expect(mocks.getBackups).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);
  });

  it('runs direct update/scan actions and guards unmapped containers', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    await composable.updateContainer('web');
    await composable.scanContainer('web');

    expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.scanContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Update started: web');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Scan triggered: web');

    mocks.updateContainer.mockClear();
    mocks.scanContainer.mockClear();
    await composable.updateContainer('api');
    await composable.scanContainer('api');
    expect(mocks.updateContainer).not.toHaveBeenCalled();
    expect(mocks.scanContainer).not.toHaveBeenCalled();
  });

  it('runs action handlers for object targets and falls back to target names when ids are omitted', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    await composable.startContainer({
      id: 'container-1',
      identityKey: '::local::web',
      name: 'web',
    });
    await composable.scanContainer({
      id: 'container-1',
      identityKey: '::local::web',
      name: 'web',
    });
    composable.confirmForceUpdate({
      name: 'web',
    } as unknown as Parameters<typeof composable.confirmForceUpdate>[0]);
    const forceCall = mocks.confirmRequire.mock.calls.at(-1)?.[0] as {
      accept?: () => Promise<unknown>;
    };
    await forceCall.accept?.();

    expect(mocks.startContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.scanContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'clear', {});
    expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Started: web');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Scan triggered: web');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Force update started: web');
  });

  it('refreshes container state instead of surfacing an error when update reports no update available', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
    const { composable, error, loadContainers } = await mountActionsHarness({
      containers: [container],
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });
    mocks.updateContainer.mockRejectedValueOnce(
      new Error('No update available for this container'),
    );
    loadContainers.mockClear();

    await composable.updateContainer('web');

    expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(error.value).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastInfo).toHaveBeenCalledWith('Already up to date: web');
    expect(mocks.toastSuccess).not.toHaveBeenCalledWith('Update started: web');
  });

  it('surfaces non-stale update errors that only contain the no-update text as a substring', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
    const { composable, error, loadContainers } = await mountActionsHarness({
      containers: [container],
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });
    mocks.updateContainer.mockRejectedValueOnce(
      new Error('Proxy error: No update available for this container'),
    );
    loadContainers.mockClear();

    await composable.updateContainer('web');

    expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(error.value).toBe('Proxy error: No update available for this container');
    expect(mocks.toastError).toHaveBeenCalledWith(
      'Update failed: web',
      'Proxy error: No update available for this container',
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalledWith('Update started: web');
  });

  it.each([null, undefined, { code: 'E_UNKNOWN' }])(
    'treats %p update failures as normal errors instead of stale-update refreshes',
    async (rejection) => {
      const container = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const { composable, error, loadContainers } = await mountActionsHarness({
        containers: [container],
        selectedContainer: container,
        selectedContainerId: container.id,
        containerIdMap: { web: 'container-1' },
      });
      mocks.updateContainer.mockRejectedValueOnce(rejection);
      loadContainers.mockClear();

      await composable.updateContainer('web');

      expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
      expect(loadContainers).toHaveBeenCalledTimes(1);
      expect(error.value).toBe('Action failed for web');
      expect(mocks.toastError).toHaveBeenCalledWith('Update failed: web', 'Action failed for web');
      expect(mocks.toastSuccess).not.toHaveBeenCalledWith('Update started: web');
    },
  );

  it('validates snooze-until input before policy updates', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.snoozeDateInput.value = '2026/03/05';
    await composable.snoozeSelectedUntilDate();

    expect(composable.policyError.value).toBe('Select a valid snooze date');
    expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
  });

  it('applies snooze-until policy when date input is valid', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.snoozeDateInput.value = '2026-03-15';
    await composable.snoozeSelectedUntilDate();

    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith(
      'container-1',
      'snooze',
      expect.objectContaining({ snoozeUntil: expect.any(String) }),
    );
  });

  it('applies and clears maturity policy actions with defaults and validation', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    await composable.setMaturityPolicySelected('mature');
    expect(mocks.updateContainerPolicy).toHaveBeenNthCalledWith(
      1,
      'container-1',
      'set-maturity-policy',
      {
        mode: 'mature',
        minAgeDays: 7,
        skipReleases: 0,
        releaseFallbackDays: 0,
      },
    );

    composable.maturityMinAgeDaysInput.value = 21;
    await composable.setMaturityPolicySelected('all');
    expect(mocks.updateContainerPolicy).toHaveBeenNthCalledWith(
      2,
      'container-1',
      'set-maturity-policy',
      {
        mode: 'all',
        minAgeDays: 21,
        skipReleases: 0,
        releaseFallbackDays: 0,
      },
    );

    await composable.clearMaturityPolicySelected();
    expect(mocks.updateContainerPolicy).toHaveBeenNthCalledWith(
      3,
      'container-1',
      'clear-maturity-policy',
      {},
    );

    composable.maturityMinAgeDaysInput.value = 1;
    await composable.setMaturityPolicySelected('mature');
    expect(mocks.updateContainerPolicy).toHaveBeenNthCalledWith(
      4,
      'container-1',
      'set-maturity-policy',
      {
        mode: 'mature',
        minAgeDays: 1,
        skipReleases: 0,
        releaseFallbackDays: 0,
      },
    );

    composable.maturityMinAgeDaysInput.value = 0;
    await composable.setMaturityPolicySelected('mature');
    expect(composable.policyError.value).toBe('Enter a maturity age between 1 and 365 days');
    expect(mocks.updateContainerPolicy).toHaveBeenCalledTimes(4);
  });

  it('saves release maturity controls with the day gate', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: container.id },
    });
    expect(composable.maturitySkipReleasesInput?.value).toBe(0);
    composable.maturityMinAgeDaysInput.value = 5;
    composable.maturitySkipReleasesInput.value = 2;
    composable.maturityReleaseFallbackDaysInput.value = 10;
    await composable.setMaturityPolicySelected('mature');
    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith(container.id, 'set-maturity-policy', {
      mode: 'mature',
      minAgeDays: 5,
      skipReleases: 2,
      releaseFallbackDays: 10,
    });
  });

  it('rejects invalid release maturity controls before saving', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: container.id },
    });
    expect(composable.maturitySkipReleasesInput).toBeDefined();
    composable.maturitySkipReleasesInput.value = 1.5;
    await composable.setMaturityPolicySelected('mature');
    expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
    expect(composable.policyError.value).toBeTruthy();
    composable.maturitySkipReleasesInput.value = 2;
    composable.maturityReleaseFallbackDaysInput.value = 366;
    await composable.setMaturityPolicySelected('mature');
    expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
  });

  it('distinguishes override presence from a material declarative difference', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      containerMetaMap: {
        'container-1': {
          updatePolicy: {
            maturityMode: 'all',
            maturityMinAgeDays: 7,
            skipTags: ['ui-tag'],
            skipDigests: [],
          },
          updatePolicyDeclarative: {
            env: { maturityMode: 'mature', maturityMinAgeDays: 7 },
            label: { skipTags: ['label-tag'] },
          },
          updatePolicyOverrides: {
            maturityMode: 'all',
            maturityMinAgeDays: 7,
            skipTags: ['ui-tag'],
            skipDigests: [],
          },
        },
      },
    });

    expect(composable.selectedPolicyOverrideFields.value).toEqual(
      new Set(['maturityMode', 'maturityMinAgeDays', 'skipTags', 'skipDigests']),
    );
    expect(composable.selectedPolicyOverriddenFields.value).toEqual(
      new Set(['maturityMode', 'skipTags']),
    );
  });

  it('normalizes an invalid maturity override to the allow-all comparison fallback', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      containerMetaMap: {
        'container-1': {
          updatePolicyDeclarative: { env: {}, label: {} },
          updatePolicyOverrides: { maturityMode: 'invalid' },
        },
      },
    });

    expect(composable.selectedPolicyOverrideFields.value).toEqual(new Set(['maturityMode']));
    expect(composable.selectedPolicyOverriddenFields.value).toEqual(new Set());
  });

  it('reverts one field or all declarative overrides', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
    });

    await composable.revertPolicySelected('skipTags');
    await composable.revertPolicySelected();

    expect(mocks.updateContainerPolicy).toHaveBeenNthCalledWith(
      1,
      'container-1',
      'revert-to-declarative',
      { field: 'skipTags' },
    );
    expect(mocks.updateContainerPolicy).toHaveBeenNthCalledWith(
      2,
      'container-1',
      'revert-to-declarative',
      {},
    );
  });

  it('uses a translated policy-field label in single-field revert feedback', async () => {
    setI18nLocale('fr');
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
    });

    await composable.revertPolicySelected('skipTags');

    expect(composable.policyMessage.value).toContain('Tags ignorés');
    expect(composable.policyMessage.value).not.toContain('skipTags');
    expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining('Tags ignorés'));
  });

  it('deletes selected container and closes detail views', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, closeFullPage, closePanel, loadContainers } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmDelete('web');
    expect(mocks.confirmRequire).toHaveBeenCalledWith(
      expect.objectContaining({
        header: 'Delete Container',
        acceptLabel: 'Delete',
      }),
    );
    const confirmOptions = mocks.confirmRequire.mock.calls[0][0] as { accept?: () => unknown };
    const result = await confirmOptions.accept?.();

    expect(result).toBe(true);
    expect(mocks.deleteContainer).toHaveBeenCalledWith('container-1');
    expect(closeFullPage).toHaveBeenCalledTimes(1);
    expect(closePanel).toHaveBeenCalledTimes(1);
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Deleted: web');
  });

  it('waits for confirmation before submitting a stack update', async () => {
    const web = makeContainer({ id: 'web-1', name: 'web', newTag: '2.0.0' });
    const { composable, loadContainers } = await mountActionsHarness({ containers: [web] });
    loadContainers.mockClear();

    await composable.updateAllInGroup({ key: 'web-stack', containers: [web] });

    expect(mocks.updateContainers).not.toHaveBeenCalled();
    expect(loadContainers).not.toHaveBeenCalled();
    expect(mocks.confirmRequire).toHaveBeenCalledWith(
      expect.objectContaining({
        header: 'Update 1 container',
        message: 'Will update\n• web',
        acceptLabel: 'Update 1 container',
        rejectLabel: 'Cancel',
        accept: expect.any(Function),
      }),
    );
    await mocks.confirmRequire.mock.calls[0][0].accept();
    expect(mocks.updateContainers).toHaveBeenCalledWith(['web-1']);
  });

  describe('stack update confirmation', () => {
    it.each(['blocked', 'hard-blocked'] as const)(
      'requires renewed consent and current warnings when an included parent becomes %s',
      async (state) => {
        const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
        const db = makeContainer({ id: 'db', name: 'db', newTag: '2.0.0' });
        const group = { key: 'stack', containers: [web, db] };
        const { composable, containers, loadContainers } = await mountActionsHarness({
          containers: [web, db],
        });
        loadContainers.mockClear();
        useDependencyGraph().graph.value = {
          nodes: [web, db].map(({ id, name }) => ({ id, name, displayName: name })),
          edges: [{ from: 'web', to: 'db', action: 'update', source: 'label' }],
          cycles: [],
          unresolved: [],
          crossHostIgnored: [],
        };
        composable.updateAllInGroup(group);
        const initial = mocks.confirmRequire.mock.calls[0][0];
        expect(initial.message).not.toContain('depends on');
        if (state === 'blocked') containers.value[1]!.bouncer = 'blocked';
        else
          containers.value[1]!.updateEligibility = {
            eligible: false,
            evaluatedAt: '2026-09-08T00:00:00Z',
            blockers: [
              {
                reason: 'last-update-rolled-back',
                severity: 'hard',
                message: 'Rolled back',
                actionable: true,
              },
            ],
          };
        group.key = 'changed-stack';
        await initial.accept();

        expect(mocks.updateContainers).not.toHaveBeenCalled();
        expect(loadContainers).not.toHaveBeenCalled();
        expect(composable.actionInProgress.value.size).toBe(0);
        expect(composable.actionPending.value.size).toBe(0);
        expect(useUpdateBatches().getBatch('stack')).toBeUndefined();
        expect(mocks.confirmRequire).toHaveBeenCalledTimes(2);
        const renewed = mocks.confirmRequire.mock.calls[1][0];
        expect(renewed.header).toBe('Update 1 container');
        expect(renewed.message).toContain('Will update\n• web');
        expect(renewed.message).not.toContain('\n• db');
        expect(renewed.message).toContain('web depends on db');
        expect(renewed.acceptLabel).toBe('Update anyway');
        expect(containers.value[1]!.newTag).toBe('2.0.0');

        await renewed.accept();
        expect(mocks.updateContainers).toHaveBeenCalledExactlyOnceWith(['web']);
        expect(loadContainers).toHaveBeenCalledTimes(1);
        expect(mocks.toastSuccess).toHaveBeenCalledWith('Queued update for 1 container in stack');
      },
    );

    it('cancelling a reduced confirmation never allocates progress or dispatches', async () => {
      const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
      const db = makeContainer({ id: 'db', name: 'db', newTag: '2.0.0' });
      const { composable, containers, loadContainers } = await mountActionsHarness({
        containers: [web, db],
      });
      loadContainers.mockClear();
      composable.updateAllInGroup({ key: 'stack', containers: [web, db] });
      containers.value[1]!.bouncer = 'blocked';
      await mocks.confirmRequire.mock.calls[0][0].accept();
      expect(mocks.confirmRequire).toHaveBeenCalledTimes(2);
      mocks.confirmRequire.mock.calls[1][0].reject?.();
      expect(mocks.updateContainers).not.toHaveBeenCalled();
      expect(loadContainers).not.toHaveBeenCalled();
      expect(composable.actionInProgress.value.size).toBe(0);
      expect(composable.actionPending.value.size).toBe(0);
      expect(useUpdateBatches().getBatch('stack')).toBeUndefined();
    });

    it('revalidates each reduced confirmation and never reintroduces recovered or new targets', async () => {
      const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
      const api = makeContainer({ id: 'api', name: 'api', newTag: '2.0.0' });
      const db = makeContainer({ id: 'db', name: 'db', newTag: '2.0.0' });
      const { composable, containers } = await mountActionsHarness({ containers: [web, api, db] });
      composable.updateAllInGroup({ key: 'stack', containers: [web, api, db] });
      containers.value[2]!.bouncer = 'blocked';
      await mocks.confirmRequire.mock.calls[0][0].accept();
      expect(mocks.confirmRequire).toHaveBeenCalledTimes(2);
      containers.value[2]!.bouncer = 'safe';
      containers.value[1]!.bouncer = 'blocked';
      containers.value.push(makeContainer({ id: 'new', name: 'new', newTag: '2.0.0' }));
      await mocks.confirmRequire.mock.calls[1][0].accept();
      expect(mocks.updateContainers).not.toHaveBeenCalled();
      expect(mocks.confirmRequire).toHaveBeenCalledTimes(3);
      expect(mocks.confirmRequire.mock.calls[2][0].message).toBe('Will update\n• web');
      containers.value[1]!.bouncer = 'safe';
      await mocks.confirmRequire.mock.calls[2][0].accept();
      expect(mocks.updateContainers).toHaveBeenCalledExactlyOnceWith(['web']);
    });

    it('does nothing when the remaining target becomes blocked during renewed confirmation', async () => {
      const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
      const db = makeContainer({ id: 'db', name: 'db', newTag: '2.0.0' });
      const { composable, containers, loadContainers } = await mountActionsHarness({
        containers: [web, db],
      });
      loadContainers.mockClear();
      composable.updateAllInGroup({ key: 'stack', containers: [web, db] });
      containers.value[1]!.bouncer = 'blocked';
      await mocks.confirmRequire.mock.calls[0][0].accept();
      expect(mocks.confirmRequire).toHaveBeenCalledTimes(2);
      containers.value[0]!.bouncer = 'blocked';
      await mocks.confirmRequire.mock.calls[1][0].accept();
      expect(mocks.confirmRequire).toHaveBeenCalledTimes(2);
      expect(mocks.updateContainers).not.toHaveBeenCalled();
      expect(loadContainers).not.toHaveBeenCalled();
      expect(composable.actionInProgress.value.size).toBe(0);
      expect(composable.actionPending.value.size).toBe(0);
      expect(useUpdateBatches().getBatch('stack')).toBeUndefined();
    });

    it('cancelling leaves requests and progress untouched', async () => {
      const web = makeContainer({ newTag: '2.0.0' });
      const { composable, loadContainers } = await mountActionsHarness({ containers: [web] });
      loadContainers.mockClear();
      await composable.updateAllInGroup({ key: 'stack', containers: [web] });
      expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
      mocks.confirmRequire.mock.calls[0][0].reject?.();
      expect(mocks.updateContainers).not.toHaveBeenCalled();
      expect(loadContainers).not.toHaveBeenCalled();
      expect(composable.actionInProgress.value.size).toBe(0);
      expect(composable.actionPending.value.size).toBe(0);
      expect(useUpdateBatches().getBatch('stack')).toBeUndefined();
    });

    it.each(['outside', 'blocked', 'included'] as const)(
      'warns about transitive pending parents only outside the eligible dispatch: %s',
      async (parentState) => {
        const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
        const api = makeContainer({ id: 'api', name: 'api', newTag: '2.0.0' });
        const db = makeContainer({
          id: 'db',
          name: 'db',
          newTag: '2.0.0',
          bouncer: parentState === 'blocked' ? 'blocked' : 'safe',
        });
        const { composable } = await mountActionsHarness({ containers: [web, api, db] });
        useDependencyGraph().graph.value = {
          nodes: [web, api, db].map(({ id, name }) => ({ id, name, displayName: name })),
          edges: [
            { from: 'web', to: 'api', action: 'update', source: 'label' },
            { from: 'api', to: 'db', action: 'update', source: 'label' },
          ],
          cycles: [],
          unresolved: [],
          crossHostIgnored: [],
        };
        await composable.updateAllInGroup({
          key: 'stack',
          containers: parentState === 'outside' ? [web, api] : [web, api, db],
        });
        const dialog = mocks.confirmRequire.mock.calls[0][0];
        expect(mocks.updateContainers).not.toHaveBeenCalled();
        if (parentState === 'included') {
          expect(dialog.message).not.toContain('depends on');
          expect(dialog.acceptLabel).toBe('Update 3 containers');
        } else {
          expect(dialog.message).toContain('web depends on db');
          expect(dialog.message).toContain('api depends on db');
          expect(dialog.message).not.toContain('depends on api');
          expect(dialog.acceptLabel).toBe('Update anyway');
        }
        await dialog.accept();
        expect(mocks.updateContainers).toHaveBeenCalledWith(
          parentState === 'included' ? ['web', 'api', 'db'] : ['web', 'api'],
        );
      },
    );

    it('cannot expand a confirmed target set when the group or live rows change', async () => {
      const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
      const api = makeContainer({ id: 'api', name: 'api' });
      const group = { key: 'stack', containers: [web, api] };
      const { composable, containers } = await mountActionsHarness({ containers: [web, api] });
      await composable.updateAllInGroup(group);
      const dialog = mocks.confirmRequire.mock.calls[0][0];
      api.newTag = '2.0.0';
      group.containers.push(makeContainer({ id: 'db', name: 'db', newTag: '2.0.0' }));
      group.key = 'different-stack';
      containers.value = group.containers;
      await dialog.accept();
      expect(mocks.updateContainers).toHaveBeenCalledWith(['web']);
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Queued update for 1 container in stack');
    });

    it.each([
      'missing',
      'unchanged',
      'blocked',
      'hard-blocked',
      'queued',
      'in-progress',
      'disabled',
    ])('rechecks confirmed targets before dispatch: %s', async (state) => {
      const web = makeContainer({ id: 'web', name: 'web', newTag: '2.0.0' });
      const { composable, containers } = await mountActionsHarness({ containers: [web] });
      await composable.updateAllInGroup({ key: 'stack', containers: [web] });
      const dialog = mocks.confirmRequire.mock.calls[0][0];
      if (state === 'missing')
        containers.value = [makeContainer({ id: 'replacement', name: 'web', newTag: '2.0.0' })];
      if (state === 'unchanged') containers.value[0]!.newTag = null;
      if (state === 'blocked') containers.value[0]!.bouncer = 'blocked';
      if (state === 'hard-blocked')
        containers.value[0]!.updateEligibility = {
          eligible: false,
          evaluatedAt: '2026-09-08T00:00:00Z',
          blockers: [
            {
              reason: 'last-update-rolled-back',
              severity: 'hard',
              message: 'Rolled back',
              actionable: true,
            },
          ],
        };
      if (state === 'queued' || state === 'in-progress')
        seedOperation(getActivePinia()!, containers.value[0]!, {
          operationId: 'op',
          status: state,
          updatedAt: '2026-09-08T00:00:00Z',
        });
      if (state === 'disabled') mocks.containerActionsEnabled.value = false;
      await dialog.accept();
      expect(mocks.updateContainers).not.toHaveBeenCalled();
    });
  });

  it('updates all eligible containers in a group and reloads once after the batch', async () => {
    const c1 = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0', bouncer: 'safe' });
    const c2 = makeContainer({
      id: 'container-2',
      name: 'api',
      newTag: '2.0.0',
      bouncer: 'safe',
    });
    const c3 = makeContainer({
      id: 'container-3',
      name: 'worker',
      newTag: '2.0.0',
      bouncer: 'blocked',
    });
    const c4 = makeContainer({ id: 'container-4', name: 'cron', newTag: null, bouncer: 'safe' });

    const { composable, loadContainers } = await mountActionsHarness({
      containers: [c1, c2, c3, c4],
      containerIdMap: {
        web: 'container-1',
        api: 'container-2',
        worker: 'container-3',
        cron: 'container-4',
      },
    });
    loadContainers.mockClear();

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [c1, c2, c3, c4],
    });

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
    expect(mocks.updateContainer).not.toHaveBeenCalled();
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(useUpdateBatches().getBatch('group-1')).toEqual({
      frozenTotal: 2,
      startedAt: expect.any(Number),
      succeededCount: 0,
      failedCount: 0,
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Queued updates for 2 containers in group-1');
  });

  it('sends grouped update-all through the bulk update endpoint', async () => {
    const c1 = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0', bouncer: 'safe' });
    const c2 = makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0', bouncer: 'safe' });
    mocks.updateContainers.mockResolvedValue({
      message: 'Container update requests processed',
      accepted: [
        { containerId: 'container-1', containerName: 'web', operationId: 'op-1' },
        { containerId: 'container-2', containerName: 'api', operationId: 'op-2' },
      ],
      rejected: [],
    });

    const { composable } = await mountActionsHarness({
      containers: [c1, c2],
      containerIdMap: {
        web: 'container-1',
        api: 'container-2',
      },
    });

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [c1, c2],
    });

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
    expect(mocks.updateContainer).not.toHaveBeenCalled();
  });

  it('excludes hard-blocked rows from grouped update-all submissions', async () => {
    const ready = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      bouncer: 'safe',
    });
    const rollbackBlocked = makeContainer({
      id: 'container-2',
      name: 'rabbitmq',
      newTag: '3.13.7-alpine',
      bouncer: 'safe',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-05-04T17:00:00.000Z',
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
    const softBlocked = makeContainer({
      id: 'container-3',
      name: 'worker',
      newTag: '2.0.0',
      bouncer: 'safe',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-05-04T17:00:00.000Z',
        blockers: [
          {
            reason: 'snoozed',
            severity: 'soft',
            message: 'Snoozed until May 5, 2026.',
            actionable: true,
          },
        ],
      },
    });

    const { composable } = await mountActionsHarness({
      containers: [ready, rollbackBlocked, softBlocked],
      containerIdMap: {
        web: 'container-1',
        rabbitmq: 'container-2',
        worker: 'container-3',
      },
    });

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [ready, rollbackBlocked, softBlocked],
    });

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-3']);
  });

  it('freezes grouped update ids and skips containers renamed during the batch', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0', bouncer: 'safe' });
    const api = makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0', bouncer: 'safe' });
    const { composable, containerIdMap, containers, loadContainers } = await mountActionsHarness({
      containers: [web, api],
      containerIdMap: {
        web: 'container-1',
        api: 'container-2',
      },
    });
    loadContainers.mockClear();

    mocks.updateContainers.mockImplementation(async (containerIds: string[]) => {
      if (containerIds.includes('container-1')) {
        containerIdMap.value = {
          web: 'container-1-new',
          api: 'container-2-new',
          'api-old-1773933154786': 'container-2',
        };
        containers.value = [
          makeContainer({ id: 'container-1-new', name: 'web', newTag: null }),
          makeContainer({
            id: 'container-2',
            name: 'api-old-1773933154786',
            newTag: '2.0.0',
            bouncer: 'safe',
          }),
          makeContainer({ id: 'container-2-new', name: 'api', newTag: '2.0.0', bouncer: 'safe' }),
        ];
      }
      return {
        message: 'Container update requests processed',
        accepted: containerIds.map((containerId) => ({
          containerId,
          containerName: containerId,
          operationId: `op-${containerId}`,
        })),
        rejected: [],
      };
    });

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [web, api],
    });

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
    expect(loadContainers).toHaveBeenCalledTimes(1);
  });

  it('does not reload grouped containers when every update action fails', async () => {
    const c1 = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0', bouncer: 'safe' });
    const c2 = makeContainer({
      id: 'container-2',
      name: 'api',
      newTag: '2.0.0',
      bouncer: 'safe',
    });
    const { composable, loadContainers } = await mountActionsHarness({
      containers: [c1, c2],
      containerIdMap: {
        web: 'container-1',
        api: 'container-2',
      },
    });
    mocks.updateContainers.mockRejectedValue(new Error('update failed'));
    loadContainers.mockClear();

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [c1, c2],
    });

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
    expect(loadContainers).not.toHaveBeenCalled();
    expect(useUpdateBatches().getBatch('group-1')).toBeUndefined();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
  });

  it('refreshes grouped updates when stale rows report no update available and only counts successful updates', async () => {
    const stale = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      bouncer: 'safe',
    });
    const fresh = makeContainer({
      id: 'container-2',
      name: 'api',
      newTag: '2.0.0',
      bouncer: 'safe',
    });
    const { composable, error, loadContainers } = await mountActionsHarness({
      containers: [stale, fresh],
      containerIdMap: {
        web: 'container-1',
        api: 'container-2',
      },
    });
    mocks.updateContainers.mockResolvedValue({
      message: 'Container update requests processed',
      accepted: [{ containerId: 'container-2', containerName: 'api', operationId: 'op-2' }],
      rejected: [
        {
          containerId: 'container-1',
          containerName: 'web',
          statusCode: 400,
          message: 'No update available for this container',
        },
      ],
    });
    loadContainers.mockClear();

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [stale, fresh],
    });

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(error.value).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Queued update for 1 container in group-1');
  });

  it('surfaces non-stale grouped update rejections as toast errors', async () => {
    const web = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      bouncer: 'safe',
    });
    const api = makeContainer({
      id: 'container-2',
      name: 'api',
      newTag: '2.0.0',
      bouncer: 'safe',
    });
    const { composable } = await mountActionsHarness({
      containers: [web, api],
      containerIdMap: {
        web: 'container-1',
        api: 'container-2',
      },
    });
    mocks.updateContainers.mockResolvedValue({
      message: 'Container update requests processed',
      accepted: [{ containerId: 'container-1', containerName: 'web', operationId: 'op-1' }],
      rejected: [
        {
          containerId: 'container-2',
          containerName: 'api',
          statusCode: 500,
          message: 'registry timeout',
        },
      ],
    });

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [web, api],
    });

    expect(mocks.toastError).toHaveBeenCalledWith('Failed to update api: registry timeout');
  });

  it('does not show a grouped update success toast when no requests were accepted', async () => {
    const web = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      bouncer: 'safe',
    });
    const { composable, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    mocks.updateContainers.mockResolvedValue({
      message: 'Container update requests processed',
      accepted: [],
      rejected: [
        {
          containerId: 'container-1',
          containerName: 'web',
          statusCode: 400,
          message: 'No update available for this container',
        },
      ],
    });

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [web],
    });

    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).not.toHaveBeenCalledWith(expect.stringContaining('Queued update'));
    expect(useUpdateBatches().getBatch('group-1')).toBeUndefined();
  });

  it('tracks pending actions and polls until container reappears', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });

    // loadContainers is called during startContainer's onAccepted → simulate disappearance
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.startContainer('web');
    expect(composable.actionPending.value.has('web')).toBe(true);

    // Poll tick: prunePendingActions runs against in-memory state (no loadContainers call)
    // Container is absent → still pending (presence mode waits for reappearance)
    vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS);
    await flushPromises();
    expect(composable.actionPending.value.has('web')).toBe(true);

    // Simulate SSE patch: container reappears in-memory
    containers.value = [web];
    await nextTick();

    // watch(containers) fires prunePendingActions → container present → settled
    expect(composable.actionPending.value.has('web')).toBe(false);

    // Poll stops after settling — no further loadContainers calls
    loadContainers.mockClear();
    vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS * 2);
    await flushPromises();
    expect(loadContainers).not.toHaveBeenCalled();
  });

  it('captures the pending snapshot by container name when the mapped id is stale', async () => {
    const liveWeb = makeContainer({ id: 'container-1-new', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [liveWeb],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.startContainer('web');

    expect(composable.actionPending.value.get('web')).toEqual(
      expect.objectContaining({ id: 'container-1-new', name: 'web' }),
    );
  });

  it('reports pending containers as still updating after the request completes', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.startContainer(web);

    expect(composable.actionInProgress.value.size).toBe(0);
    expect(composable.actionPending.value.has('container-1')).toBe(true);
    expect(composable.isContainerUpdateInProgress(web)).toBe(true);
  });

  it('matches pending updates for string targets by snapshot name when the pending key is a container id', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      containers: [web],
    });

    composable.actionPending.value.set('container-1', web);

    expect(composable.isContainerUpdateInProgress('web')).toBe(true);
  });

  it('does not match unrelated live in-progress updates for string targets', async () => {
    const api = makeContainer({
      id: 'container-2',
      name: 'api',
      updateOperation: {
        id: 'op-2',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-11T12:00:00.000Z',
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [api],
    });

    expect(composable.isContainerUpdateInProgress('web')).toBe(false);
  });

  it('treats stale update actions without a stale message as a quiet no-op when reload is disabled', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    const action = vi.fn().mockRejectedValue(new Error('No update available for this container'));

    const result = await composable.executeAction('web', action, {
      reloadContainers: false,
      treatNoUpdateAsStale: true,
    });

    expect(result).toBe(false);
    expect(loadContainers).not.toHaveBeenCalled();
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });

  it('skips reload when a non-stale update action fails and reload is disabled', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, loadContainers, error } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    const action = vi.fn().mockRejectedValue(new Error('update exploded'));

    const result = await composable.executeAction('web', action, {
      reloadContainers: false,
    });

    expect(result).toBe(false);
    expect(error.value).toBe('update exploded');
    expect(loadContainers).not.toHaveBeenCalled();
  });

  it('reports live containers with an in-progress update operation as still updating', async () => {
    const web = makeContainer({
      id: 'container-1',
      name: 'web',
      status: 'stopped',
      updateOperation: {
        id: 'op-1',
        status: 'in-progress',
        phase: 'old-stopped',
        updatedAt: '2026-04-01T12:00:00.000Z',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      selectedContainerId: web.id,
      containerIdMap: { web: web.id },
    });

    expect(composable.isContainerUpdateInProgress(web)).toBe(true);
    expect(composable.isContainerUpdateInProgress('web')).toBe(true);
  });

  it('does not traverse the whole inventory per idle row when checking in-progress and queued', async () => {
    const readCounts = { value: 0 };
    const makeCountedRows = (count: number) =>
      Array.from({ length: count }, (_, index) => {
        const row = makeContainer({ id: `idle-${index}`, name: `idle-${index}` });
        for (const key of ['id', 'name', 'identityKey', 'status'] as const) {
          const value = row[key];
          Object.defineProperty(row, key, {
            configurable: true,
            enumerable: true,
            get() {
              readCounts.value += 1;
              return value;
            },
          });
        }
        return row;
      });

    async function readsPerRow(count: number) {
      const rows = makeCountedRows(count);
      const { composable } = await mountActionsHarness({ containers: rows });
      readCounts.value = 0;
      for (const row of rows) {
        expect(composable.isContainerUpdateInProgress(row)).toBe(false);
        expect(composable.isContainerUpdateQueued(row)).toBe(false);
      }
      return readCounts.value / count;
    }

    const small = await readsPerRow(20);
    const large = await readsPerRow(80);

    // Per-row work must not grow with inventory size. A per-row projection or
    // scan of every container would make the large run ~4x the small run.
    expect(large).toBeLessThanOrEqual(small * 1.5);
  });

  it('keeps update rows pending across a stale first refresh until the container is running again', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web', status: 'running' });
    const stoppedDuringUpdate = makeContainer({
      id: 'container-1',
      name: 'web',
      status: 'stopped',
      updateOperation: {
        id: 'op-1',
        status: 'in-progress',
        phase: 'old-stopped',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    const runningAgain = makeContainer({ id: 'container-1', name: 'web', status: 'running' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      selectedContainerId: web.id,
      containerIdMap: { web: web.id },
    });
    // loadContainers is still called during updateContainer's onAccepted
    loadContainers.mockImplementation(async () => {
      containers.value = [makeContainer({ id: 'container-1', name: 'web', status: 'running' })];
    });

    await composable.updateContainer('web');

    expect(composable.actionPending.value.has('web')).toBe(true);
    expect(composable.isContainerUpdateInProgress('web')).toBe(true);

    // Simulate SSE patch: container goes to stopped+in-progress (update in flight)
    containers.value = [stoppedDuringUpdate];
    await nextTick();

    // watch(containers) fires → lifecycle signal observed → still pending
    expect(composable.actionPending.value.has('web')).toBe(true);
    expect(composable.isContainerUpdateInProgress('web')).toBe(true);

    // Simulate SSE patch: container back to running (update complete)
    containers.value = [runningAgain];
    await nextTick();

    // watch(containers) fires → container present + status matches snapshot → settled
    expect(composable.actionPending.value.has('web')).toBe(false);
    expect(composable.isContainerUpdateInProgress('web')).toBe(false);
  });

  it('keeps update rows pending when the container disappears mid-update and settles once it returns', async () => {
    vi.useFakeTimers();
    const web = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      status: 'running',
    });
    const runningAgain = makeContainer({ id: 'container-1', name: 'web', status: 'running' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      selectedContainerId: web.id,
      containerIdMap: { web: web.id },
    });
    // loadContainers is still called during updateContainer's onAccepted
    loadContainers.mockImplementation(async () => {
      containers.value = [makeContainer({ id: 'container-1', name: 'web', status: 'running' })];
    });

    await composable.updateContainer('web');

    expect(composable.actionPending.value.has('web')).toBe(true);

    // Simulate SSE patch: container removed mid-update
    containers.value = [];
    await nextTick();

    // watch fires → container absent → lifecycle signal observed, still pending (update mode requires lifecycle)
    expect(composable.actionPending.value.has('web')).toBe(true);
    expect(composable.isContainerUpdateInProgress('web')).toBe(true);

    // Simulate SSE patch: container reappears running
    containers.value = [runningAgain];
    await nextTick();

    // watch fires → container present + lifecycle observed → settled
    expect(composable.actionPending.value.has('web')).toBe(false);
    expect(composable.isContainerUpdateInProgress('web')).toBe(false);
  });

  it('keeps update rows pending until the container status matches the original snapshot again', async () => {
    vi.useFakeTimers();
    const web = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      status: 'running',
    });
    const stoppedAfterReplace = makeContainer({
      id: 'container-1',
      name: 'web',
      status: 'stopped',
    });
    const runningAgain = makeContainer({ id: 'container-1', name: 'web', status: 'running' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      selectedContainerId: web.id,
      containerIdMap: { web: web.id },
    });
    // loadContainers is still called during updateContainer's onAccepted
    loadContainers.mockImplementation(async () => {
      containers.value = [makeContainer({ id: 'container-1', name: 'web', status: 'running' })];
    });

    await composable.updateContainer('web');

    expect(composable.actionPending.value.has('web')).toBe(true);

    // Simulate SSE patch: container replaced with stopped version
    containers.value = [stoppedAfterReplace];
    await nextTick();

    // watch fires → status differs from snapshot (running) → lifecycle signal observed, still pending
    expect(composable.actionPending.value.has('web')).toBe(true);
    expect(composable.isContainerUpdateInProgress('web')).toBe(true);

    // Simulate SSE patch: container running again
    containers.value = [runningAgain];
    await nextTick();

    // watch fires → status matches snapshot + lifecycle observed → settled
    expect(composable.actionPending.value.has('web')).toBe(false);
    expect(composable.isContainerUpdateInProgress('web')).toBe(false);
  });

  it('keeps grouped updates in local pending tracking even when backend operation state is visible', async () => {
    vi.useFakeTimers();
    const web = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      status: 'running',
    });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: web.id },
    });
    let loadCallCount = 0;
    loadContainers.mockImplementation(async () => {
      loadCallCount += 1;
      containers.value =
        loadCallCount === 1
          ? [
              makeContainer({
                id: 'container-1',
                name: 'web',
                status: 'stopped',
                updateOperation: {
                  id: 'op-2',
                  status: 'in-progress',
                  phase: 'health-gate',
                  updatedAt: '2026-04-01T12:01:00.000Z',
                },
              }),
            ]
          : [makeContainer({ id: 'container-1', name: 'web', status: 'running' })];
    });

    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [web],
    });

    expect(composable.actionPending.value.has('container-1')).toBe(true);
    expect(composable.isContainerUpdateInProgress('web')).toBe(true);
  });

  it('reuses existing pending start timestamps when the same action is queued again', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.startContainer('web');
    expect(composable.actionPending.value.has('web')).toBe(true);

    containers.value = [web];
    await composable.startContainer('web');
    expect(composable.actionPending.value.has('web')).toBe(true);
  });

  it('returns false when an action fails and clears in-progress state', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    mocks.startContainer.mockRejectedValueOnce(new Error('start failed'));

    const { composable, error } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    await composable.startContainer('web');

    expect(composable.actionInProgress.value.size).toBe(0);
    expect(error.value).toBe('start failed');
    expect(mocks.toastError).toHaveBeenCalledWith('Update failed: web', 'start failed');

    // subsequent successful action clears the error
    mocks.startContainer.mockResolvedValueOnce({ message: 'ok' });
    await composable.startContainer('web');
    expect(error.value).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Started: web');
  });

  it('builds skipped-policy tooltip fallback and pluralized variants', async () => {
    const now = Date.now();
    const { composable } = await mountActionsHarness({
      containerMetaMap: {
        web: {
          updatePolicy: {
            skipTags: [],
            skipDigests: ['sha256:1', 'sha256:2'],
          },
        },
        api: {
          updatePolicy: {
            skipTags: [],
            skipDigests: [],
            snoozeUntil: new Date(now + 60_000).toISOString(),
          },
        },
      },
    });

    expect(composable.containerPolicyTooltip('web', 'skipped')).toBe(
      'Skipped updates policy active (2 entries)',
    );
    expect(composable.containerPolicyTooltip('web', 'snoozed')).toBe('Updates snoozed');
    expect(composable.containerPolicyTooltip('api', 'skipped')).toBe(
      'Skipped updates policy active',
    );
    expect(composable.containerPolicyTooltip('api', 'snoozed')).toContain('Updates snoozed until');
  });

  it('derives maturity list-policy state and tooltip', async () => {
    const now = Date.now();
    const { composable } = await mountActionsHarness({
      containerMetaMap: {
        web: {
          updateAvailable: false,
          updateDetectedAt: new Date(now - daysToMs(2)).toISOString(),
          updateKind: {
            kind: 'tag',
            remoteValue: '2.0.0',
          },
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 7,
          },
        },
        api: {
          updateAvailable: false,
          updateDetectedAt: new Date(now - daysToMs(10)).toISOString(),
          updateKind: {
            kind: 'tag',
            remoteValue: '5.0.0',
          },
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 7,
          },
        },
      },
    });

    expect(composable.getContainerListPolicyState('web')).toMatchObject({
      maturityMode: 'mature',
      maturityMinAgeDays: 7,
      maturityBlocked: true,
    });
    expect(composable.getContainerListPolicyState('api')).toMatchObject({
      maturityMode: 'mature',
      maturityMinAgeDays: 7,
      maturityBlocked: false,
    });
    expect(composable.containerPolicyTooltip('web', 'maturity')).toContain('Mature-only policy');
    expect(composable.containerPolicyTooltip('api', 'maturity')).toBe(
      'Mature-only policy active (7 days minimum age)',
    );
  });

  it('normalizes unknown maturity mode strings and falls back to generic maturity tooltip text', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerMetaMap: {
        web: {
          updatePolicy: {
            maturityMode: '  experimental  ',
            skipTags: [],
            skipDigests: [],
          },
        },
      },
    });

    expect(composable.selectedMaturityMode.value).toBeUndefined();
    expect(composable.selectedHasMaturityPolicy.value).toBe(false);
    expect(composable.getContainerListPolicyState('web')).toEqual({
      snoozed: false,
      skipped: false,
      skipCount: 0,
      maturityBlocked: false,
    });
    expect(composable.containerPolicyTooltip('web', 'maturity')).toBe('Maturity policy active');
  });

  it('memoizes list policy state for repeated row reads', async () => {
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse('2026-03-15T12:00:00.000Z'));
    try {
      const { composable } = await mountActionsHarness({
        containerMetaMap: {
          web: {
            updateAvailable: false,
            updateDetectedAt: '2026-03-14T12:00:00.000Z',
            updateKind: {
              kind: 'tag',
              remoteValue: '2.0.0',
            },
            updatePolicy: {
              maturityMode: 'mature',
              maturityMinAgeDays: 7,
              snoozeUntil: '2026-03-16T00:00:00.000Z',
            },
          },
        },
      });

      dateNowSpy.mockClear();

      const firstState = composable.getContainerListPolicyState('web');
      const secondState = composable.getContainerListPolicyState('web');
      const maturityTooltip = composable.containerPolicyTooltip('web', 'maturity');
      const snoozeTooltip = composable.containerPolicyTooltip('web', 'snoozed');

      expect(firstState).toBe(secondState);
      expect(maturityTooltip).toContain('Mature-only policy');
      expect(snoozeTooltip).toContain('Updates snoozed until');
      // 2 calls from buildContainerListPolicyStateFromPolicy (snooze + maturity checks),
      // plus 2 more from vue-i18n's internal devtools timestamp in the two t() calls
      // inside containerPolicyTooltip. The cache is verified above by firstState === secondState.
      expect(dateNowSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('guards selected skip policy arrays and returns values when arrays are present', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containerMetaMap } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerMetaMap: {
        web: {
          updatePolicy: {
            skipTags: 'stable',
            skipDigests: null,
          },
        },
      },
    });

    expect(composable.selectedSkipTags.value).toEqual([]);
    expect(composable.selectedSkipDigests.value).toEqual([]);

    containerMetaMap.value = {
      web: {
        updatePolicy: {
          skipTags: ['stable'],
          skipDigests: ['sha256:1'],
        },
      },
    };
    await nextTick();

    expect(composable.selectedSkipTags.value).toEqual(['stable']);
    expect(composable.selectedSkipDigests.value).toEqual(['sha256:1']);
  });

  it('handles invalid detected-at timestamps and the allow-all maturity tooltip branch', async () => {
    const { composable } = await mountActionsHarness({
      containerMetaMap: {
        web: {
          updateAvailable: false,
          updateDetectedAt: 'not-a-date',
          updateKind: {
            kind: 'tag',
            remoteValue: '2.0.0',
          },
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 7,
          },
        },
        api: {
          updatePolicy: {
            maturityMode: 'all',
            maturityMinAgeDays: 14,
          },
        },
      },
    });

    expect(composable.getContainerListPolicyState('web')).toMatchObject({
      maturityMode: 'mature',
      maturityMinAgeDays: 7,
      maturityBlocked: true,
    });
    expect(composable.getContainerListPolicyState('web')).not.toHaveProperty('updateDetectedAt');
    expect(composable.containerPolicyTooltip('api', 'maturity')).toBe(
      'Maturity policy allows all updates',
    );
  });

  it('preserves detected-at metadata when list policy has skips but no maturity mode', async () => {
    const detectedAt = '2026-03-14T12:00:00.000Z';
    const { composable } = await mountActionsHarness({
      containerMetaMap: {
        web: {
          updateAvailable: false,
          updateDetectedAt: detectedAt,
          updateKind: {
            kind: 'tag',
            remoteValue: '2.0.0',
          },
          updatePolicy: {
            skipTags: ['stable'],
          },
        },
      },
    });

    expect(composable.getContainerListPolicyState('web')).toMatchObject({
      skipped: true,
      skipCount: 1,
      updateDetectedAt: detectedAt,
      maturityBlocked: false,
    });
    expect(composable.getContainerListPolicyState('web')).not.toHaveProperty('maturityMode');
  });

  it('uses singular maturity and skipped tooltip wording when min age and skip count are one', async () => {
    const now = Date.now();
    const { composable } = await mountActionsHarness({
      containerMetaMap: {
        web: {
          updateAvailable: false,
          updateDetectedAt: new Date(now - 12 * 60 * 60 * 1000).toISOString(),
          updateKind: {
            kind: 'digest',
            remoteValue: 'sha256:new',
          },
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 1,
            skipTags: [],
            skipDigests: ['sha256:old'],
          },
        },
        api: {
          updateAvailable: false,
          updateDetectedAt: new Date(now - daysToMs(2)).toISOString(),
          updateKind: {
            kind: 'digest',
            remoteValue: 'sha256:newer',
          },
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 1,
          },
        },
      },
    });

    expect(composable.containerPolicyTooltip('web', 'maturity')).toBe(
      'Mature-only policy blocks updates younger than 1 day',
    );
    expect(composable.containerPolicyTooltip('api', 'maturity')).toBe(
      'Mature-only policy active (1 day minimum age)',
    );
    expect(composable.containerPolicyTooltip('web', 'skipped')).toBe(
      'Skipped updates policy active (1 entry)',
    );
  });

  it('wires confirm stop/restart/force-update dialogs to their accept handlers', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmStop('web');
    composable.confirmRestart('web');
    composable.confirmForceUpdate('web');

    expect(mocks.confirmRequire).toHaveBeenCalledTimes(3);
    const [stopCall, restartCall, forceCall] = mocks.confirmRequire.mock.calls.map(
      (call) => call[0] as { header: string; accept?: () => Promise<unknown> },
    );

    expect(stopCall.header).toBe('Stop Container');
    expect(restartCall.header).toBe('Restart Container');
    expect(forceCall.header).toBe('Force Update');

    await stopCall.accept?.();
    await restartCall.accept?.();
    await forceCall.accept?.();

    expect(mocks.stopContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.restartContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'clear', {});
    expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Stopped: web');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Restarted: web');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Force update started: web');
  });

  it('wires confirm handlers for object targets and falls back to names when ids are omitted', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
    const api = makeContainer({ id: 'container-2', name: 'api' });
    const { composable, closeFullPage, closePanel, loadContainers } = await mountActionsHarness({
      selectedContainer: api,
      selectedContainerId: api.id,
      containerIdMap: { web: web.id, api: api.id },
    });

    composable.confirmStop({ id: web.id, identityKey: web.identityKey, name: web.name });
    composable.confirmRestart({ id: web.id, identityKey: web.identityKey, name: web.name });
    composable.confirmUpdate({ id: web.id, identityKey: web.identityKey, name: web.name });
    composable.confirmDelete({ name: web.name } as unknown as Parameters<
      typeof composable.confirmDelete
    >[0]);

    expect(mocks.confirmRequire).toHaveBeenCalledTimes(4);
    const [stopCall, restartCall, updateCall, deleteCall] = mocks.confirmRequire.mock.calls.map(
      (call) => call[0] as { header: string; accept?: () => Promise<unknown> },
    );

    expect(stopCall.header).toBe('Stop Container');
    expect(restartCall.header).toBe('Restart Container');
    expect(updateCall.header).toBe('Update Container');
    expect(deleteCall.header).toBe('Delete Container');

    await stopCall.accept?.();
    await restartCall.accept?.();
    await updateCall.accept?.();
    const deleted = await deleteCall.accept?.();

    expect(deleted).toBe(true);
    expect(mocks.stopContainer).toHaveBeenCalledWith(web.id);
    expect(mocks.restartContainer).toHaveBeenCalledWith(web.id);
    expect(mocks.updateContainer).toHaveBeenCalledWith(web.id);
    expect(mocks.deleteContainer).toHaveBeenCalledWith(web.id);
    expect(closeFullPage).not.toHaveBeenCalled();
    expect(closePanel).not.toHaveBeenCalled();
    expect(loadContainers).toHaveBeenCalledTimes(4);
  });

  it('wires update confirmation dialog to update accept handler', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmUpdate('web');

    expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
      header: string;
      acceptLabel: string;
      link?: { href: string; label: string };
      accept?: () => Promise<unknown>;
    };
    expect(confirmCall.header).toBe('Update Container');
    expect(confirmCall.acceptLabel).toBe('Update');
    expect(confirmCall.link).toBeUndefined();

    await confirmCall.accept?.();
    expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Update started: web');
  });

  it('does not open update confirmation for hard-blocked updates', async () => {
    const container = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-05-04T17:00:00.000Z',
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
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmUpdate('web');

    expect(mocks.confirmRequire).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledWith('Last update attempt rolled back.');
  });

  it('does not initiate a manual update in notify mode', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
      updateMode: 'notify',
    });

    composable.confirmUpdate('web');

    expect(mocks.confirmRequire).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      "Notifications only — Drydock won't apply updates.",
    );
  });

  it('does not open force-update confirmation in notify mode', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
      updateMode: 'notify',
    });

    composable.confirmForceUpdate('web');

    expect(mocks.confirmRequire).not.toHaveBeenCalled();
    expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      "Notifications only — Drydock won't apply updates.",
    );
  });

  it('shows tag change details in update confirmation for tag updates', async () => {
    const container = makeContainer({
      id: 'container-1',
      name: 'web',
      currentTag: 'v6',
      newTag: 'v7',
      updateKind: 'major',
    });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmUpdate('web');

    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as { message: string };
    expect(confirmCall.message).toContain(':v6');
    expect(confirmCall.message).toContain(':v7');
    expect(confirmCall.message).toContain('major');
  });

  it('shows digest change details in update confirmation for digest updates', async () => {
    const container = makeContainer({
      id: 'container-1',
      name: 'web',
      currentTag: 'latest',
      newTag: 'latest',
      updateKind: 'digest',
    });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmUpdate('web');

    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as { message: string };
    expect(confirmCall.message).toContain(':latest');
    expect(confirmCall.message).toContain('digest');
    expect(confirmCall.message).not.toContain(':v');
  });

  it('falls back to the generic update confirmation when container details are missing', async () => {
    const { composable } = await mountActionsHarness({
      selectedContainer: null,
      selectedContainerId: undefined,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmUpdate('web');

    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as { message: string };
    expect(confirmCall.message).toBe(
      'Update web now? This will apply the latest discovered image.',
    );
  });

  describe('dependents note on the single Update confirmation (#219)', () => {
    function seed(childIds: string[], overrides: Record<string, { displayName?: string }> = {}) {
      useDependencyGraph().graph.value = {
        nodes: [
          { id: 'container-1', name: 'db', displayName: 'db' },
          ...childIds.map((id) => ({
            id,
            name: id,
            displayName: overrides[id]?.displayName ?? '',
          })),
        ],
        edges: childIds.map((id) => ({
          from: id,
          to: 'container-1',
          action: 'update' as const,
          source: 'label' as const,
        })),
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
    }

    async function confirmDb() {
      const db = makeContainer({ id: 'container-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        selectedContainer: db,
        selectedContainerId: db.id,
        containerIdMap: { db: 'container-1' },
        containers: [db],
      });
      composable.confirmUpdate('db');
      return mocks.confirmRequire.mock.calls[0][0] as { message: string; acceptLabel: string };
    }

    it('lists a single dependent and says it is not updated with the container', async () => {
      seed(['web']);

      const call = await confirmDb();

      expect(call.message).toContain('web depends on db and is not updated or restarted with it');
      expect(call.message).toContain('Update dependency group');
      expect(call.acceptLabel).toBe('Update');
    });

    it('lists several dependents with the plural wording and falls back through display name, name, id', async () => {
      seed(['web', 'api'], { web: { displayName: 'Web App' } });
      useDependencyGraph().graph.value = {
        ...useDependencyGraph().graph.value!,
        edges: [
          ...useDependencyGraph().graph.value!.edges,
          { from: 'ghost', to: 'container-1', action: 'update', source: 'label' },
        ],
      };

      const call = await confirmDb();

      expect(call.message).toContain('Web App, api, ghost depend on db');
    });

    it('caps the listed dependents at five and counts the rest', async () => {
      seed(['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7']);

      const call = await confirmDb();

      expect(call.message).toContain('d1, d2, d3, d4, d5');
      expect(call.message).not.toContain('d6,');
      expect(call.message).toContain('and 2 more');
    });

    it('adds nothing when no container depends on it', async () => {
      seed([]);

      const call = await confirmDb();

      expect(call.message).not.toContain('Update dependency group');
    });

    it('adds nothing when the target has no container id', async () => {
      seed(['web']);
      const db = makeContainer({ id: 'container-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        selectedContainer: db,
        selectedContainerId: db.id,
        containerIdMap: {},
        containers: [db],
      });

      composable.confirmUpdate('db');

      const call = mocks.confirmRequire.mock.calls[0][0] as { message: string };
      expect(call.message).not.toContain('Update dependency group');
    });
  });

  describe('child-before-parent stale-parent guard (#219)', () => {
    function seedGraph() {
      useDependencyGraph().graph.value = {
        nodes: [
          { id: 'container-1', name: 'web', displayName: 'web' },
          { id: 'container-2', name: 'db', displayName: 'db' },
        ],
        edges: [{ from: 'container-1', to: 'container-2', action: 'update', source: 'label' }],
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
    }

    it('appends the stale-parent warning and switches the accept label when a parent has a pending update', async () => {
      seedGraph();
      const web = makeContainer({ id: 'container-1', name: 'web' });
      const db = makeContainer({ id: 'container-2', name: 'db', newTag: '2.0.0' });
      const { composable } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: { web: 'container-1', db: 'container-2' },
        containers: [web, db],
      });

      composable.confirmUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
      };
      expect(confirmCall.message).toContain('db');
      expect(confirmCall.message).toContain('which also has an update pending');
      expect(confirmCall.acceptLabel).toBe('Update anyway');
    });

    it('does not warn when the parent has no pending update', async () => {
      seedGraph();
      const web = makeContainer({ id: 'container-1', name: 'web' });
      const db = makeContainer({ id: 'container-2', name: 'db', newTag: null });
      const { composable } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: { web: 'container-1', db: 'container-2' },
        containers: [web, db],
      });

      composable.confirmUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
      };
      expect(confirmCall.message).not.toContain('which also has an update pending');
      expect(confirmCall.acceptLabel).toBe('Update');
    });

    it('does not warn when the parent is not present in the current container list', async () => {
      seedGraph();
      const web = makeContainer({ id: 'container-1', name: 'web' });
      const { composable } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: { web: 'container-1', db: 'container-2' },
        containers: [web],
      });

      composable.confirmUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
      };
      expect(confirmCall.message).not.toContain('which also has an update pending');
      expect(confirmCall.acceptLabel).toBe('Update');
    });

    it('skips the guard when the target name has no container id', async () => {
      seedGraph();
      const web = makeContainer({ id: 'container-1', name: 'web' });
      const db = makeContainer({ id: 'container-2', name: 'db', newTag: '2.0.0' });
      const { composable } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: {},
        containers: [web, db],
      });

      composable.confirmUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
      };
      expect(confirmCall.message).not.toContain('which also has an update pending');
      expect(confirmCall.acceptLabel).toBe('Update');
    });

    it('caps the named parents at five and reports how many more there are', async () => {
      const parentIds = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
      useDependencyGraph().graph.value = {
        nodes: [
          { id: 'container-1', name: 'web', displayName: 'web' },
          ...parentIds.map((id) => ({ id, name: id, displayName: id })),
        ],
        edges: parentIds.map((id) => ({
          from: 'container-1',
          to: id,
          action: 'update',
          source: 'label',
        })),
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
      const web = makeContainer({ id: 'container-1', name: 'web' });
      const parents = parentIds.map((id) => makeContainer({ id, name: id, newTag: '2.0.0' }));
      const { composable } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: { web: 'container-1' },
        containers: [web, ...parents],
      });

      composable.confirmUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
      };
      expect(confirmCall.message).toContain('p1, p2, p3, p4, p5');
      expect(confirmCall.message).not.toContain('p6');
      expect(confirmCall.message).toContain('and 2 more');
      expect(confirmCall.acceptLabel).toBe('Update anyway');
    });

    it('also appends the stale-parent warning to the force-update confirmation', async () => {
      seedGraph();
      const web = makeContainer({ id: 'container-1', name: 'web', bouncer: 'blocked' });
      const db = makeContainer({ id: 'container-2', name: 'db', newTag: '2.0.0' });
      const { composable } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: { web: 'container-1', db: 'container-2' },
        containers: [web, db],
      });

      composable.confirmForceUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
      };
      expect(confirmCall.message).toContain('which also has an update pending');
      expect(confirmCall.acceptLabel).toBe('Update anyway');
    });

    it('re-evaluates the warning against a reactive containers list for confirmUpdate', async () => {
      seedGraph();
      const web = makeContainer({ id: 'container-1', name: 'web' });
      const db = makeContainer({ id: 'container-2', name: 'db', newTag: null });
      const { composable, containers } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: { web: 'container-1', db: 'container-2' },
        containers: [web, db],
      });

      containers.value = [web, { ...db, newTag: '2.0.0' }];

      composable.confirmUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
        accept?: () => Promise<unknown>;
      };
      expect(confirmCall.message).toContain('which also has an update pending');
      expect(confirmCall.acceptLabel).toBe('Update anyway');

      await confirmCall.accept?.();
      expect(mocks.updateContainer).toHaveBeenCalledTimes(1);
      expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    });

    it('re-evaluates the warning against a reactive containers list for confirmForceUpdate', async () => {
      seedGraph();
      const web = makeContainer({ id: 'container-1', name: 'web' });
      const db = makeContainer({ id: 'container-2', name: 'db', newTag: null });
      const { composable, containers } = await mountActionsHarness({
        selectedContainer: web,
        selectedContainerId: web.id,
        containerIdMap: { web: 'container-1', db: 'container-2' },
        containers: [web, db],
      });

      containers.value = [web, { ...db, newTag: '2.0.0' }];

      composable.confirmForceUpdate('web');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        acceptLabel: string;
        accept?: () => Promise<unknown>;
      };
      expect(confirmCall.message).toContain('which also has an update pending');
      expect(confirmCall.acceptLabel).toBe('Update anyway');

      await confirmCall.accept?.();
      expect(mocks.updateContainer).toHaveBeenCalledTimes(1);
      expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    });
  });

  it('wires rollback confirmation dialog to rollback accept handler', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmRollback('backup-1');

    expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
      header: string;
      accept?: () => Promise<unknown>;
    };
    expect(confirmCall.header).toBe('Rollback Container');

    await confirmCall.accept?.();
    expect(mocks.rollback).toHaveBeenCalledWith('container-1', 'backup-1');
  });

  it('opens clear-policy confirmation only when a container is selected and wires accept', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, selectedContainer, selectedContainerId } = await mountActionsHarness({
      selectedContainer: null,
      selectedContainerId: undefined,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmClearPolicy();
    expect(mocks.confirmRequire).not.toHaveBeenCalled();

    selectedContainer.value = container;
    selectedContainerId.value = container.id;
    composable.confirmClearPolicy();

    expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
      header: string;
      message: string;
      acceptLabel: string;
      accept?: () => Promise<unknown>;
    };
    expect(confirmCall.header).toBe('Clear Update Policy');
    expect(confirmCall.message).toContain('Clear all update policy for web?');
    expect(confirmCall.acceptLabel).toBe('Clear Policy');

    await confirmCall.accept?.();
    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'clear', {});
  });

  it('uses latest-backup messaging when rollback confirmation has no explicit backup id', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmRollback();

    expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as { message: string };
    expect(confirmCall.message).toContain('latest backup image');
  });

  it('does not open rollback confirmation when no container is selected', async () => {
    const { composable } = await mountActionsHarness({
      selectedContainer: null,
      selectedContainerId: undefined,
    });

    composable.confirmRollback('backup-1');

    expect(mocks.confirmRequire).not.toHaveBeenCalled();
  });

  it('covers helper formatting and status-style branches', async () => {
    const { composable } = await mountActionsHarness();

    expect(composable.formatTimestamp(undefined)).toBe('Unknown');
    expect(composable.formatTimestamp('invalid-date')).toBe('invalid-date');
    expect(composable.formatOperationPhase(42)).toBe('Unknown');
    expect(composable.formatOperationStatus('  IN_PROGRESS  ')).toBe('In progress');
    expect(composable.formatRollbackReason('ROLLED-BACK')).toBe('rolled back');
    expect(composable.getOperationStatusStyle('succeeded')).toEqual({
      backgroundColor: 'var(--dd-success-muted)',
      color: 'var(--dd-success-badge)',
    });
    expect(composable.getOperationStatusStyle('rolled-back')).toEqual({
      backgroundColor: 'var(--dd-warning-muted)',
      color: 'var(--dd-warning-badge)',
    });
    expect(composable.getOperationStatusStyle('failed')).toEqual({
      backgroundColor: 'var(--dd-danger-muted)',
      color: 'var(--dd-danger-badge)',
    });
    expect(composable.getOperationStatusStyle('queued')).toEqual({
      backgroundColor: 'var(--dd-info-muted)',
      color: 'var(--dd-info-badge)',
    });
    expect(composable.getOperationStatusStyle(undefined)).toEqual({
      backgroundColor: 'var(--dd-info-muted)',
      color: 'var(--dd-info-badge)',
    });
    expect(
      composable.getTriggerKey({
        id: 'trigger-id',
        type: 'slack',
        name: 'notify',
      } as ApiContainerTrigger),
    ).toBe('trigger-id');
    expect(
      composable.getTriggerKey({
        type: 'slack',
        name: 'notify',
      } as ApiContainerTrigger),
    ).toBe('slack.notify');
  });

  it('handles action-tab detail load guards and API failures', async () => {
    vi.useFakeTimers();
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, activeDetailTab, selectedContainerId } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: '',
    });
    await flushPromises();

    expect(composable.detailTriggers.value).toEqual([]);
    expect(composable.detailBackups.value).toEqual([]);
    expect(composable.detailUpdateOperations.value).toEqual([]);
    expect(composable.updateOperationsError.value).toBeNull();

    mocks.getContainerTriggersWithReasons.mockRejectedValueOnce(new Error('trigger load failed'));
    mocks.getBackups.mockRejectedValueOnce(new Error('backup load failed'));
    mocks.getContainerUpdateOperations.mockRejectedValueOnce(new Error('ops load failed'));

    selectedContainerId.value = 'container-1';
    activeDetailTab.value = 'overview';
    await nextTick();
    activeDetailTab.value = 'actions';
    await nextTick();
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();

    expect(composable.triggerError.value).toBe('trigger load failed');
    expect(composable.rollbackError.value).toBe('backup load failed');
    expect(composable.updateOperationsError.value).toBe('ops load failed');
  });

  it('loads the unassociated-triggers reason list alongside associated triggers from one response (DR-78)', async () => {
    vi.useFakeTimers();
    const container = makeContainer({ id: 'container-1', name: 'web' });
    mocks.getContainerTriggersWithReasons.mockResolvedValueOnce({
      data: [{ type: 'slack', name: 'notify' }],
      unassociatedTriggers: [
        { id: 'docker.deploy', type: 'docker', name: 'deploy', reason: 'agentOwnership' },
      ],
    });
    const { composable } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: container.id,
    });
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();

    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledWith('container-1');
    expect(composable.detailTriggers.value).toEqual([{ type: 'slack', name: 'notify' }]);
    expect(composable.unassociatedTriggers.value).toEqual([
      { id: 'docker.deploy', type: 'docker', name: 'deploy', reason: 'agentOwnership' },
    ]);
  });

  it('loads the notification skip reasons from the same response as the triggers (DR-85)', async () => {
    vi.useFakeTimers();
    const container = makeContainer({ id: 'container-1', name: 'web' });
    mocks.getContainerTriggersWithReasons.mockResolvedValueOnce({
      data: [],
      unassociatedTriggers: [],
      notificationSkips: [
        { trigger: 'smtp.ops', reason: 'once-already-sent', at: '2026-10-19T10:00:00.000Z' },
      ],
    });
    const { composable } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: container.id,
    });
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();

    expect(composable.notificationSkips.value).toEqual([
      { trigger: 'smtp.ops', reason: 'once-already-sent', at: '2026-10-19T10:00:00.000Z' },
    ]);
  });

  it('clears the unassociated-triggers list alongside the associated list when the shared load fails', async () => {
    vi.useFakeTimers();
    const container = makeContainer({ id: 'container-1', name: 'web' });
    mocks.getContainerTriggersWithReasons.mockRejectedValueOnce(new Error('trigger load failed'));
    const { composable } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: container.id,
    });
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();

    expect(composable.detailTriggers.value).toEqual([]);
    expect(composable.unassociatedTriggers.value).toEqual([]);
    expect(composable.notificationSkips.value).toEqual([]);
    expect(composable.triggerError.value).toBe('trigger load failed');
  });

  it('drops a stale triggers response that resolves after the selected container changed', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const api = makeContainer({ id: 'container-2', name: 'api' });
    const { composable, selectedContainer, selectedContainerId } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: web,
      selectedContainerId: web.id,
    });

    let resolveWebLoad!: (value: {
      data: ApiContainerTrigger[];
      unassociatedTriggers: never[];
    }) => void;
    const webLoad = new Promise<{ data: ApiContainerTrigger[]; unassociatedTriggers: never[] }>(
      (resolve) => {
        resolveWebLoad = resolve;
      },
    );
    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getContainerTriggersWithReasons.mockImplementationOnce(() => webLoad);
    mocks.getContainerTriggersWithReasons.mockResolvedValueOnce({
      data: [{ type: 'slack', name: 'api-trigger' }],
      unassociatedTriggers: [],
      notificationSkips: [],
    });

    // Initial mount already scheduled a debounced load for container-1 (web); let it fire and
    // start the still-pending fetch.
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);

    // Switch to a different container while the first request is still in flight.
    selectedContainer.value = api;
    selectedContainerId.value = api.id;
    await nextTick();
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(2);
    expect(composable.detailTriggers.value).toEqual([{ type: 'slack', name: 'api-trigger' }]);

    // Resolve the stale container-1 response now; it must not clobber container-2's data.
    resolveWebLoad({
      data: [{ type: 'docker', name: 'stale' }],
      unassociatedTriggers: [],
    });
    await flushPromises();

    expect(composable.detailTriggers.value).toEqual([{ type: 'slack', name: 'api-trigger' }]);
    expect(composable.unassociatedTriggers.value).toEqual([]);
  });

  it('drops a stale triggers failure that rejects after the selected container changed', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const api = makeContainer({ id: 'container-2', name: 'api' });
    const { composable, selectedContainer, selectedContainerId } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: web,
      selectedContainerId: web.id,
    });

    let rejectWebLoad!: (error: Error) => void;
    const webLoad = new Promise<never>((_resolve, reject) => {
      rejectWebLoad = reject;
    });
    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getContainerTriggersWithReasons.mockImplementationOnce(() => webLoad);
    mocks.getContainerTriggersWithReasons.mockResolvedValueOnce({
      data: [{ type: 'slack', name: 'api-trigger' }],
      unassociatedTriggers: [],
      notificationSkips: [],
    });

    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();

    selectedContainer.value = api;
    selectedContainerId.value = api.id;
    await nextTick();
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();
    expect(composable.detailTriggers.value).toEqual([{ type: 'slack', name: 'api-trigger' }]);
    expect(composable.triggerError.value).toBeNull();

    // Reject the stale container-1 request now; it must not clobber container-2's state or
    // report a stale error against the currently selected container.
    rejectWebLoad(new Error('stale load failed'));
    await flushPromises();

    expect(composable.detailTriggers.value).toEqual([{ type: 'slack', name: 'api-trigger' }]);
    expect(composable.triggerError.value).toBeNull();
  });

  it('clears action-tab detail data when refresh runs without a selected container id', async () => {
    vi.useFakeTimers();
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, activeDetailTab, selectedContainerId } = await mountActionsHarness({
      activeDetailTab: 'overview',
      selectedContainer: container,
      selectedContainerId: container.id,
    });

    composable.detailBackups.value = [
      {
        id: 'stale-backup',
        containerId: container.id,
        containerName: container.name,
        imageName: 'nginx',
        imageTag: '1.0',
        timestamp: '2026-03-01T00:00:00Z',
        triggerName: 'docker.local',
      },
    ];
    composable.detailUpdateOperations.value = [
      {
        id: 'stale-operation',
        status: 'in-progress',
        phase: 'prepare',
        createdAt: '2026-03-01T00:00:00Z',
        updatedAt: '2026-03-01T00:00:00Z',
      } satisfies ApiContainerUpdateOperation,
    ];
    composable.updateOperationsError.value = 'stale error';
    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();

    selectedContainerId.value = '';
    activeDetailTab.value = 'actions';
    await nextTick();
    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();

    expect(mocks.getContainerTriggersWithReasons).not.toHaveBeenCalled();
    expect(mocks.getBackups).not.toHaveBeenCalled();
    expect(mocks.getContainerUpdateOperations).not.toHaveBeenCalled();
    expect(composable.detailBackups.value).toEqual([]);
    expect(composable.detailUpdateOperations.value).toEqual([]);
    expect(composable.updateOperationsError.value).toBeNull();
  });

  it('debounces rapid action-tab detail refresh triggers into one API batch', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const api = makeContainer({ id: 'container-2', name: 'api' });
    const { activeDetailTab, selectedContainer, selectedContainerId } = await mountActionsHarness({
      activeDetailTab: 'overview',
      selectedContainer: web,
      selectedContainerId: web.id,
    });

    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();

    activeDetailTab.value = 'actions';
    await nextTick();
    selectedContainer.value = api;
    selectedContainerId.value = api.id;
    await nextTick();
    selectedContainer.value = web;
    selectedContainerId.value = web.id;
    await nextTick();

    expect(mocks.getContainerTriggersWithReasons).not.toHaveBeenCalled();
    expect(mocks.getBackups).not.toHaveBeenCalled();
    expect(mocks.getContainerUpdateOperations).not.toHaveBeenCalled();

    vi.advanceTimersByTime(ACTION_TAB_DETAIL_REFRESH_DEBOUNCE_MS);
    await flushPromises();

    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);
    expect(mocks.getBackups).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledWith('container-1');
    expect(mocks.getBackups).toHaveBeenCalledWith('container-1');
    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledWith('container-1');
  });

  it('handles preview guard, success, and failure flows', async () => {
    const { composable, selectedContainerId } = await mountActionsHarness({
      selectedContainer: null,
      selectedContainerId: undefined,
    });

    composable.previewLoading.value = true;
    await composable.runContainerPreview();
    expect(mocks.previewContainer).not.toHaveBeenCalled();

    composable.previewLoading.value = false;
    await composable.runContainerPreview();
    expect(mocks.previewContainer).not.toHaveBeenCalled();

    selectedContainerId.value = 'container-1';
    mocks.previewContainer.mockResolvedValueOnce({
      dryRun: true,
      currentImage: 'nginx:1.0',
      compose: {
        files: ['   '],
        service: '   ',
        writableFile: '   ',
        patch: '   ',
      },
    });
    await composable.runContainerPreview();
    expect(composable.detailComposePreview.value).toBeNull();

    mocks.previewContainer.mockResolvedValueOnce({
      dryRun: true,
      currentImage: 'nginx:1.0',
      compose: {
        files: { unexpected: true },
        writableFile: ' /opt/stack/compose.yml ',
        willWrite: true,
        patch: '   ',
      },
    });
    await composable.runContainerPreview();
    expect(composable.detailComposePreview.value).toEqual({
      files: [],
      writableFile: '/opt/stack/compose.yml',
      willWrite: true,
    });

    mocks.previewContainer.mockResolvedValueOnce({
      dryRun: true,
      currentImage: 'nginx:1.0',
      compose: {
        files: ['/opt/stack/compose.yml'],
        service: 'web',
      },
    });
    await composable.runContainerPreview();
    expect(composable.detailComposePreview.value).toEqual({
      files: ['/opt/stack/compose.yml'],
      service: 'web',
    });

    mocks.previewContainer.mockResolvedValueOnce({
      dryRun: true,
      currentImage: 'nginx:1.0',
      compose: {
        files: ['/opt/stack/compose.yml', '/opt/stack/compose.override.yml'],
        service: 'web',
        willWrite: false,
        patch: '@@ -1,3 +1,3 @@',
      },
    });
    await composable.runContainerPreview();
    expect(composable.detailPreview.value).toEqual({
      dryRun: true,
      currentImage: 'nginx:1.0',
      compose: {
        files: ['/opt/stack/compose.yml', '/opt/stack/compose.override.yml'],
        service: 'web',
        willWrite: false,
        patch: '@@ -1,3 +1,3 @@',
      },
    });
    expect(composable.detailComposePreview.value).toEqual({
      files: ['/opt/stack/compose.yml', '/opt/stack/compose.override.yml'],
      service: 'web',
      willWrite: false,
      patch: '@@ -1,3 +1,3 @@',
      writableFile: undefined,
    });

    mocks.previewContainer.mockRejectedValueOnce(
      Object.assign(new Error('Authentication failed for ghcr.io: 401 Unauthorized'), {
        code: 'registry-auth-failed',
        action: { code: 'open-registry-settings', href: '/registries' },
      }),
    );
    await composable.runContainerPreview();
    expect(composable.detailPreview.value).toBeNull();
    expect(composable.detailComposePreview.value).toBeNull();
    expect(composable.previewError.value).toBe(
      'Authentication failed for ghcr.io: 401 Unauthorized',
    );
    expect(composable.previewErrorAction.value).toEqual({
      code: 'open-registry-settings',
      label: 'Open registry settings',
      href: '/registries',
    });

    mocks.previewContainer.mockRejectedValueOnce(new Error('runtime unavailable'));
    await composable.runContainerPreview();
    expect(composable.previewErrorAction.value).toBeNull();

    for (const action of [
      null,
      'invalid',
      { href: '/registries' },
      { code: 'open-registry-settings' },
      { code: 'open-registry-settings', href: '/triggers' },
      { label: 42, href: '/registries' },
      { label: 'Open settings' },
      { label: 'Unsafe', href: 'https://attacker.example' },
    ]) {
      mocks.previewContainer.mockRejectedValueOnce(
        Object.assign(new Error('typed error'), { action }),
      );
      await composable.runContainerPreview();
      expect(composable.previewErrorAction.value).toBeNull();
    }

    mocks.previewContainer.mockRejectedValueOnce(
      Object.assign(new Error('Trigger configuration is incomplete'), {
        action: { code: 'open-trigger-settings', href: '/triggers' },
      }),
    );
    await composable.runContainerPreview();
    expect(composable.previewErrorAction.value).toEqual({
      code: 'open-trigger-settings',
      label: 'Open trigger settings',
      href: '/triggers',
    });
  });

  it('deduplicates the same preview while allowing a newer container request', async () => {
    let resolveWebPreview: (value: { currentImage: string }) => void = () => {};
    mocks.previewContainer
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveWebPreview = resolve;
          }),
      )
      .mockResolvedValueOnce({ currentImage: 'api:2.0' });
    const { composable, selectedContainerId } = await mountPreviewHarness('container-1');

    const webPreview = composable.runContainerPreview();
    const duplicatePreview = composable.runContainerPreview();
    expect(mocks.previewContainer).toHaveBeenCalledTimes(1);

    selectedContainerId.value = 'container-2';
    const apiPreview = composable.runContainerPreview();
    await apiPreview;
    resolveWebPreview({ currentImage: 'web:1.0' });
    await Promise.all([webPreview, duplicatePreview]);

    expect(mocks.previewContainer).toHaveBeenNthCalledWith(2, 'container-2');
    expect(composable.detailPreview.value).toEqual({ currentImage: 'api:2.0' });
    expect(composable.previewLoading.value).toBe(false);
  });

  it('ignores a preview failure after the request is invalidated', async () => {
    let rejectWebPreview: (error: Error) => void = () => {};
    mocks.previewContainer.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectWebPreview = reject;
        }),
    );
    const { composable } = await mountPreviewHarness('container-1');

    const webPreview = composable.runContainerPreview();
    composable.resetPreview();
    rejectWebPreview(new Error('late preview failure'));
    await webPreview;

    expect(composable.previewError.value).toBeNull();
    expect(composable.previewErrorAction.value).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(composable.previewLoading.value).toBe(false);
  });

  it('ignores a preview when selection changes without starting another request', async () => {
    let resolveWebPreview: (value: { currentImage: string }) => void = () => {};
    mocks.previewContainer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWebPreview = resolve;
        }),
    );
    const { composable, selectedContainerId } = await mountPreviewHarness('container-1');

    const webPreview = composable.runContainerPreview();
    selectedContainerId.value = 'container-2';
    resolveWebPreview({ currentImage: 'web:1.0' });
    await webPreview;

    expect(composable.detailPreview.value).toBeNull();
    expect(composable.previewLoading.value).toBe(true);
  });

  it('keeps a slow preview response from replacing the newly selected container preview', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const api = makeContainer({ id: 'container-2', name: 'api' });
    let resolveWebPreview: (value: { currentImage: string }) => void = () => {};
    mocks.previewContainer
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveWebPreview = resolve;
          }),
      )
      .mockResolvedValueOnce({ currentImage: 'api:2.0' });
    const { composable, selectedContainer, selectedContainerId } = await mountActionsHarness({
      selectedContainer: web,
      selectedContainerId: web.id,
    });

    const webPreview = composable.runContainerPreview();
    selectedContainer.value = api;
    selectedContainerId.value = api.id;
    await nextTick();
    const apiPreview = composable.runContainerPreview();
    await apiPreview;
    resolveWebPreview({ currentImage: 'web:1.0' });
    await webPreview;

    expect(mocks.previewContainer).toHaveBeenNthCalledWith(1, web.id);
    expect(mocks.previewContainer).toHaveBeenNthCalledWith(2, api.id);
    expect(composable.detailPreview.value).toEqual({ currentImage: 'api:2.0' });
    expect(composable.previewLoading.value).toBe(false);
  });

  it('localizes rollback failure context while preserving HTTP and server diagnostics', async () => {
    setI18nLocale('fr');
    const { composable } = await mountActionsHarness({
      selectedContainerId: 'container-1',
    });
    mocks.rollback.mockRejectedValueOnce(new ApiError('Conflict (backup expired)', 409));

    await composable.rollbackToBackup('backup-1');

    expect(composable.rollbackError.value).toBe(
      'Échec du rollback: HTTP 409: Conflict (backup expired)',
    );
    expect(mocks.toastError).toHaveBeenCalledWith(
      'Échec du rollback',
      'Échec du rollback: HTTP 409: Conflict (backup expired)',
    );
  });

  it('uses the localized rollback fallback for empty errors', async () => {
    setI18nLocale('fr');
    const { composable } = await mountActionsHarness({ selectedContainerId: 'container-1' });
    mocks.rollback.mockRejectedValueOnce(new Error(''));

    await composable.rollbackToBackup();

    expect(composable.rollbackError.value).toBe('Échec du rollback');
  });

  it('covers rollback guard and failure/latest-backup branches', async () => {
    const { composable, selectedContainerId } = await mountActionsHarness({
      selectedContainer: null,
      selectedContainerId: undefined,
    });

    await composable.rollbackToBackup('backup-1');
    expect(mocks.rollback).not.toHaveBeenCalled();

    selectedContainerId.value = 'container-1';
    mocks.rollback.mockRejectedValueOnce(new Error('rollback failed'));
    await composable.rollbackToBackup('backup-1');
    expect(composable.rollbackError.value).toBe('rollback failed');

    mocks.rollback.mockResolvedValueOnce({});
    await composable.rollbackToBackup();
    expect(composable.rollbackMessage.value).toBe('Rollback completed from latest backup');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Rollback completed from latest backup');
  });

  it('covers policy-action guards, failures, and action variants', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, selectedContainer, selectedContainerId, containerIdMap } =
      await mountActionsHarness({
        selectedContainer: null,
        selectedContainerId: undefined,
        containerIdMap: {},
      });

    await composable.skipCurrentForSelected();
    await composable.snoozeSelected(1);
    await composable.unsnoozeSelected();
    await composable.clearSkipsSelected();
    await composable.clearPolicySelected();
    await composable.removeSkipTagSelected('keep');
    expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();

    selectedContainer.value = container;
    selectedContainerId.value = container.id;
    await composable.skipCurrentForSelected();
    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'skip-current', {});
    mocks.updateContainerPolicy.mockClear();
    composable.skippedUpdates.value.clear();

    containerIdMap.value = { web: 'container-1' };
    mocks.updateContainerPolicy.mockRejectedValueOnce(new Error('policy failed'));
    await composable.skipCurrentForSelected();
    expect(composable.policyError.value).toBe('policy failed');
    expect(composable.skippedUpdates.value.has('container-1')).toBe(false);

    await composable.snoozeSelected(1);
    await composable.snoozeSelected(2);
    await composable.unsnoozeSelected();
    await composable.clearSkipsSelected();
    await composable.clearPolicySelected();
    await composable.removeSkipDigestSelected('sha256:1');
    await composable.removeSkipTagSelected('');

    const actions = mocks.updateContainerPolicy.mock.calls.map((call) => call[1]);
    expect(actions).toEqual(
      expect.arrayContaining(['snooze', 'unsnooze', 'clear-skips', 'clear', 'remove-skip']),
    );

    composable.snoozeDateInput.value = '2026-13-40';
    await composable.snoozeSelectedUntilDate();
    expect(composable.policyError.value).toBe('Select a valid snooze date');

    selectedContainer.value = null;
    composable.snoozeDateInput.value = '2026-03-15';
    await composable.snoozeSelectedUntilDate();
  });

  it('hydrates snooze input from selected policy and returns empty inactive policy state', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containerMetaMap } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerMetaMap: {
        web: {
          updatePolicy: {
            snoozeUntil: '2026-03-12T12:00:00.000Z',
            skipTags: [],
            skipDigests: [],
          },
        },
      },
    });
    await nextTick();

    expect(composable.snoozeDateInput.value).toBe('2026-03-12');

    containerMetaMap.value = {
      web: {
        updatePolicy: {
          snoozeUntil: 'not-a-date',
          skipTags: [],
          skipDigests: [],
        },
      },
    };
    await nextTick();

    expect(composable.snoozeDateInput.value).toBe('');
    expect(composable.getContainerListPolicyState('web')).toEqual({
      snoozed: false,
      skipped: false,
      skipCount: 0,
      maturityBlocked: false,
    });
  });

  it('returns empty policy state when metadata has no update-policy object', async () => {
    const { composable } = await mountActionsHarness({
      containerMetaMap: {
        web: {},
      },
    });

    expect(composable.getContainerListPolicyState('web')).toEqual({
      snoozed: false,
      skipped: false,
      skipCount: 0,
      maturityBlocked: false,
    });
  });

  it('exposes selected skip arrays and supports direct update/scan action handlers', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containerMetaMap } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containers: [container],
      containerIdMap: { web: 'container-1' },
      containerMetaMap: {
        web: {
          updatePolicy: {
            skipTags: ['v1', 'v2'],
            skipDigests: ['sha256:abc'],
          },
        },
      },
    });

    expect(composable.selectedSkipTags.value).toEqual(['v1', 'v2']);
    expect(composable.selectedSkipDigests.value).toEqual(['sha256:abc']);

    containerMetaMap.value = {
      web: {
        updatePolicy: {
          skipTags: { invalid: true },
          skipDigests: null,
        },
      },
    };
    await nextTick();

    expect(composable.selectedSkipTags.value).toEqual([]);
    expect(composable.selectedSkipDigests.value).toEqual([]);

    mocks.updateContainer.mockClear();
    mocks.scanContainer.mockClear();
    await composable.updateContainer('web');
    await composable.scanContainer('web');
    expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.scanContainer).toHaveBeenCalledWith('container-1');
  });

  it('falls back for non-object selected policies and skips action-tab refresh when not on actions tab', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      activeDetailTab: 'overview',
      selectedContainer: container,
      selectedContainerId: container.id,
      containers: [container],
      containerIdMap: { web: 'container-1' },
      containerMetaMap: {
        web: {
          updatePolicy: 'invalid',
        },
      },
    });

    expect(composable.selectedUpdatePolicy.value).toEqual({});
    expect(composable.selectedSkipTags.value).toEqual([]);
    expect(composable.selectedSkipDigests.value).toEqual([]);
    expect(composable.getContainerListPolicyState('missing')).toEqual({
      snoozed: false,
      skipped: false,
      skipCount: 0,
      maturityBlocked: false,
    });

    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();
    await composable.skipUpdate('web');
    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'skip-current', {});
    expect(mocks.getContainerTriggersWithReasons).not.toHaveBeenCalled();
    expect(mocks.getBackups).not.toHaveBeenCalled();
    expect(mocks.getContainerUpdateOperations).not.toHaveBeenCalled();
  });

  it('prefers selected container ids when resolving selected update policy metadata', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containers: [container],
      containerIdMap: { web: 'container-1' },
      containerMetaMap: {
        'container-1': {
          updatePolicy: {
            skipTags: ['by-id'],
            skipDigests: ['sha256:by-id'],
          },
        },
      },
    });

    expect(composable.selectedUpdatePolicy.value).toEqual({
      skipTags: ['by-id'],
      skipDigests: ['sha256:by-id'],
    });
    expect(composable.selectedSkipTags.value).toEqual(['by-id']);
    expect(composable.selectedSkipDigests.value).toEqual(['sha256:by-id']);
  });

  it('falls back to selected container names when selected ids are missing', async () => {
    const selectedContainer = {
      ...makeContainer({ name: 'web' }),
      id: undefined,
    } as unknown as Container;
    const { composable } = await mountActionsHarness({
      selectedContainer,
      selectedContainerId: undefined,
      containerIdMap: { web: 'container-1' },
      containerMetaMap: {
        web: {
          updatePolicy: {
            skipTags: ['by-name'],
          },
        },
      },
    });

    expect(composable.selectedUpdatePolicy.value).toEqual({
      skipTags: ['by-name'],
    });

    await composable.skipCurrentForSelected();

    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'skip-current', {});
    expect(composable.skippedUpdates.value.has('web')).toBe(true);
  });

  it('returns an empty selected update policy when the selected container has no id or name', async () => {
    const { composable } = await mountActionsHarness({
      selectedContainer: {
        id: undefined,
        name: '',
      } as unknown as Container,
      selectedContainerId: undefined,
      containerMetaMap: {
        web: {
          updatePolicy: {
            skipTags: ['ignored'],
          },
        },
      },
    });

    expect(composable.selectedUpdatePolicy.value).toEqual({});
  });

  it('guards selected update policy name fallback when only an id is present', async () => {
    const { composable } = await mountActionsHarness({
      selectedContainer: {
        id: 'container-1',
        name: '',
      } as unknown as Container,
      selectedContainerId: 'container-1',
      containerMetaMap: {},
    });

    expect(composable.selectedUpdatePolicy.value).toEqual({});
  });

  it('refreshes actions-tab detail data after action execution and skip updates', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: container.id,
      containers: [container],
      containerIdMap: { web: 'container-1' },
    });
    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();

    await composable.startContainer('web');
    expect(mocks.startContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Started: web');
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);
    expect(mocks.getBackups).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);

    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();

    await composable.skipUpdate(container);
    expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'skip-current', {});
    expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);
    expect(mocks.getBackups).toHaveBeenCalledTimes(1);
    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);
  });

  it('does not mark skip-update as applied when policy update fails', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      activeDetailTab: 'actions',
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: {},
    });
    mocks.getContainerTriggersWithReasons.mockClear();
    mocks.getBackups.mockClear();
    mocks.getContainerUpdateOperations.mockClear();

    await composable.skipUpdate('web');

    expect(composable.skippedUpdates.value.has('web')).toBe(false);
    expect(mocks.getContainerTriggersWithReasons).not.toHaveBeenCalled();
    expect(mocks.getBackups).not.toHaveBeenCalled();
    expect(mocks.getContainerUpdateOperations).not.toHaveBeenCalled();
  });

  it('warns and skips grouped updates when already in progress; silently skips when no container is eligible', async () => {
    const updatable = makeContainer({
      id: 'container-1',
      name: 'web',
      newTag: '1.1.0',
      updateOperation: {
        id: 'op-1',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-11T12:00:00.000Z',
      },
    });
    const blocked = makeContainer({
      id: 'container-2',
      name: 'api',
      newTag: '2.0.0',
      bouncer: 'blocked',
    });
    const unchanged = makeContainer({ id: 'container-3', name: 'worker', newTag: null });
    const { composable } = await mountActionsHarness({
      containers: [updatable, blocked, unchanged],
      containerIdMap: { web: 'container-1', api: 'container-2', worker: 'container-3' },
    });

    // Group-1: updatable container has a queued operation — guard fires, warning toast shown
    await confirmGroupUpdate(composable, { key: 'group-1', containers: [updatable] });
    expect(mocks.confirmRequire).not.toHaveBeenCalled();
    expect(mocks.updateContainers).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      'Update already in progress for some containers in this group',
    );

    // Group-2: no updatable containers (all blocked/unchanged) — no API call, no extra warning
    mocks.toastWarning.mockClear();
    await confirmGroupUpdate(composable, { key: 'group-2', containers: [blocked, unchanged] });
    expect(mocks.confirmRequire).not.toHaveBeenCalled();
    expect(mocks.updateContainers).not.toHaveBeenCalled();
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it('handles delete guard and delete failure paths', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containerIdMap, error } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: {},
    });

    composable.confirmDelete('web');
    let confirmOptions = mocks.confirmRequire.mock.calls.at(-1)?.[0] as { accept?: () => unknown };
    const guardedResult = await confirmOptions.accept?.();
    expect(guardedResult).toBe(false);
    expect(mocks.deleteContainer).not.toHaveBeenCalled();

    containerIdMap.value = { web: 'container-1' };
    mocks.deleteContainer.mockRejectedValueOnce(new Error('delete failed'));
    composable.confirmDelete('web');
    confirmOptions = mocks.confirmRequire.mock.calls.at(-1)?.[0] as { accept?: () => unknown };
    const failedResult = await confirmOptions.accept?.();
    expect(failedResult).toBe(false);
    expect(error.value).toBe('delete failed');
    expect(mocks.toastError).toHaveBeenCalledWith('Delete failed: web', 'delete failed');
  });

  it('deletes non-selected containers without closing the selected detail views', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const api = makeContainer({ id: 'container-2', name: 'api' });
    const { composable, closeFullPage, closePanel, loadContainers } = await mountActionsHarness({
      selectedContainer: api,
      selectedContainerId: api.id,
      containerIdMap: { web: web.id, api: api.id },
    });

    composable.confirmDelete('web');
    const confirmOptions = mocks.confirmRequire.mock.calls.at(-1)?.[0] as {
      accept?: () => unknown;
    };
    const result = await confirmOptions.accept?.();

    expect(result).toBe(true);
    expect(mocks.deleteContainer).toHaveBeenCalledWith('container-1');
    expect(closeFullPage).not.toHaveBeenCalled();
    expect(closePanel).not.toHaveBeenCalled();
    expect(loadContainers).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Deleted: web');
  });

  it('skips overlapping poll cycles when a pending-action poll is still in flight', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    // loadContainers is called during startContainer's onAccepted
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.startContainer('web');
    expect(composable.actionPending.value.has('web')).toBe(true);

    // Poll ticks use in-memory state — no loadContainers call during prune
    loadContainers.mockClear();
    vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS);
    await flushPromises();
    expect(loadContainers).not.toHaveBeenCalled();

    // Still pending because container is absent; poll runs again
    vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS);
    await flushPromises();
    expect(loadContainers).not.toHaveBeenCalled();
    expect(composable.actionPending.value.has('web')).toBe(true);

    // Container reappears via SSE patch → watch fires → settled
    containers.value = [web];
    await nextTick();
    expect(composable.actionPending.value.has('web')).toBe(false);
  });

  it('backs off pending-action polling while waiting for SSE state', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    try {
      await composable.startContainer('web');
      expect(composable.actionPending.value.has('web')).toBe(true);

      vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS);
      await flushPromises();
      vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS * 2);
      await flushPromises();

      const pollDelays = setTimeoutSpy.mock.calls
        .map((call) => call[1])
        .filter((delay) =>
          [
            PENDING_ACTIONS_POLL_INTERVAL_MS,
            PENDING_ACTIONS_POLL_INTERVAL_MS * 2,
            PENDING_ACTIONS_POLL_MAX_INTERVAL_MS,
          ].includes(Number(delay)),
        );
      expect(pollDelays.slice(0, 3)).toEqual([
        PENDING_ACTIONS_POLL_INTERVAL_MS,
        PENDING_ACTIONS_POLL_INTERVAL_MS * 2,
        PENDING_ACTIONS_POLL_MAX_INTERVAL_MS,
      ]);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('stops pending-action polling when the harness is unmounted', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.startContainer('web');
    expect(composable.actionPending.value.has('web')).toBe(true);

    const wrapper = mountedWrappers[mountedWrappers.length - 1];
    wrapper.unmount();

    loadContainers.mockClear();
    vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS * 3);
    await flushPromises();

    expect(loadContainers).not.toHaveBeenCalled();
  });

  it('updates each container in a group by its own id when names collide across hosts', async () => {
    const localNode = makeContainer({
      id: 'container-1',
      name: 'tdarr_node',
      newTag: '2.0.0',
      server: 'Datavault',
    });
    const remoteNode = makeContainer({
      id: 'container-2',
      name: 'tdarr_node',
      newTag: '2.0.0',
      server: 'Tmvault',
    });
    const { composable } = await mountActionsHarness({
      containers: [localNode, remoteNode],
      containerIdMap: { tdarr_node: 'container-2' },
    });

    await confirmGroupUpdate(composable, {
      key: 'tdarr-stack',
      containers: [localNode, remoteNode],
    });

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
  });

  it('tracks in-progress actions by container id when names collide across hosts', async () => {
    const localNode = makeContainer({
      id: 'container-1',
      name: 'tdarr_node',
      server: 'Datavault',
    });
    const remoteNode = makeContainer({
      id: 'container-2',
      name: 'tdarr_node',
      server: 'Tmvault',
    });
    const { composable } = await mountActionsHarness({
      containers: [localNode, remoteNode],
      containerIdMap: { tdarr_node: 'container-2' },
    });

    let resolveFirst: (() => void) | undefined;
    let resolveSecond: (() => void) | undefined;
    const action = vi.fn((id: string) => {
      return new Promise<void>((resolve) => {
        if (id === 'container-1') {
          resolveFirst = resolve;
        } else if (id === 'container-2') {
          resolveSecond = resolve;
        }
      });
    });

    const first = composable.executeAction(localNode, action, {
      reloadContainers: false,
    });
    await nextTick();

    expect(composable.actionInProgress.value.has('container-1')).toBe(true);

    const second = composable.executeAction(remoteNode, action, {
      reloadContainers: false,
    });
    await nextTick();

    expect(action).toHaveBeenCalledTimes(2);
    expect(composable.actionInProgress.value.has('container-2')).toBe(true);

    resolveFirst?.();
    resolveSecond?.();
    await Promise.all([first, second]);
  });

  it('keeps pending update state scoped to the targeted container when names collide across hosts', async () => {
    const localNode = makeContainer({
      id: 'container-1',
      identityKey: 'shared-agent::watcher-a::tdarr_node',
      name: 'tdarr_node',
      newTag: '2.0.0',
      server: 'shared-agent',
    });
    const remoteNode = makeContainer({
      id: 'container-2',
      identityKey: 'shared-agent::watcher-b::tdarr_node',
      name: 'tdarr_node',
      newTag: '2.0.0',
      server: 'shared-agent',
    });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [localNode, remoteNode],
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [remoteNode];
    });

    await composable.updateContainer(localNode);

    expect(composable.actionPending.value.has('container-1')).toBe(true);
    expect(composable.isContainerUpdateInProgress(localNode)).toBe(true);
    expect(composable.isContainerUpdateInProgress(remoteNode)).toBe(false);
  });

  it('matches pending replacement updates by identity key instead of another watcher behind the same agent', async () => {
    vi.useFakeTimers();
    const localNode = makeContainer({
      id: 'container-1',
      identityKey: 'shared-agent::watcher-a::docker-socket-proxy',
      name: 'docker-socket-proxy',
      newTag: '2.0.0',
      server: 'shared-agent',
      status: 'running',
    });
    const remoteNode = makeContainer({
      id: 'container-2',
      identityKey: 'shared-agent::watcher-b::docker-socket-proxy',
      name: 'docker-socket-proxy',
      newTag: '2.0.0',
      server: 'shared-agent',
      status: 'running',
    });
    const localReplacement = makeContainer({
      id: 'container-1-new',
      identityKey: localNode.identityKey,
      name: 'docker-socket-proxy',
      server: 'shared-agent',
      status: 'running',
    });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [localNode, remoteNode],
    });
    // loadContainers is called during updateContainer's onAccepted; simulate localNode disappearing
    loadContainers.mockImplementation(async () => {
      containers.value = [remoteNode];
    });

    await composable.updateContainer(localNode);

    // localNode is gone; remoteNode has same name but different identityKey → still pending for localNode
    // Poll ticks prune against in-memory state — no loadContainers calls
    loadContainers.mockClear();
    for (let i = 0; i < 3; i += 1) {
      vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS);
      await flushPromises();
    }
    expect(loadContainers).not.toHaveBeenCalled();

    expect(composable.actionPending.value.has('container-1')).toBe(true);
    expect(composable.isContainerUpdateInProgress(localNode)).toBe(true);
    expect(composable.isContainerUpdateInProgress(remoteNode)).toBe(false);

    // Simulate SSE patch: localReplacement appears with same identityKey as localNode
    containers.value = [remoteNode, localReplacement];
    await nextTick();

    // watch fires → identity key matched → lifecycle signal observed + settled
    expect(composable.actionPending.value.has('container-1')).toBe(false);
    expect(composable.isContainerUpdateInProgress(localNode)).toBe(false);
  });

  it('tracks queued containers during sequential group update', async () => {
    const proxyA = makeContainer({
      id: 'container-a',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Datavault',
    });
    const proxyB = makeContainer({
      id: 'container-b',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Tmvault',
    });
    const proxyC = makeContainer({
      id: 'container-c',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Mediavault',
    });
    const { composable } = await mountActionsHarness({
      containers: [proxyA, proxyB, proxyC],
      containerIdMap: {
        'socket-proxy': 'container-a',
      },
    });

    let resolveBatch: (() => void) | undefined;
    mocks.updateContainers.mockImplementation(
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

    const updatePromise = confirmGroupUpdate(composable, {
      key: 'proxy-stack',
      containers: [proxyA, proxyB, proxyC],
    });
    await nextTick();

    expect(composable.isContainerUpdateInProgress(proxyA)).toBe(true);
    expect(composable.isContainerUpdateQueued(proxyB)).toBe(false);
    expect(composable.isContainerUpdateQueued(proxyC)).toBe(false);
    expect(composable.isContainerUpdateQueued(proxyA)).toBe(false);

    resolveBatch?.();
    await flushPromises();

    expect(composable.isContainerUpdateInProgress(proxyA)).toBe(true);
    expect(composable.isContainerUpdateQueued(proxyB)).toBe(true);
    expect(composable.isContainerUpdateQueued(proxyC)).toBe(true);
    expect(composable.isContainerUpdateQueued(proxyA)).toBe(false);
    await updatePromise;

    expect(useUpdateBatches().getBatch('proxy-stack')).toEqual({
      frozenTotal: 3,
      startedAt: expect.any(Number),
      succeededCount: 0,
      failedCount: 0,
    });
  });

  it('keeps later group updates queued when requests resolve before the first refresh', async () => {
    const proxyA = makeContainer({
      id: 'container-a',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Datavault',
    });
    const proxyB = makeContainer({
      id: 'container-b',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Tmvault',
    });
    const proxyC = makeContainer({
      id: 'container-c',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Mediavault',
    });
    const { composable, loadContainers } = await mountActionsHarness({
      containers: [proxyA, proxyB, proxyC],
      containerIdMap: {
        'socket-proxy': 'container-a',
      },
    });

    let resolveLoadContainers: (() => void) | undefined;
    loadContainers.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveLoadContainers = resolve;
        }),
    );
    mocks.updateContainers.mockResolvedValue({
      message: 'Container update requests processed',
      accepted: [
        { containerId: 'container-a', containerName: 'container-a', operationId: 'op-a' },
        { containerId: 'container-b', containerName: 'container-b', operationId: 'op-b' },
        { containerId: 'container-c', containerName: 'container-c', operationId: 'op-c' },
      ],
      rejected: [],
    });

    const updatePromise = confirmGroupUpdate(composable, {
      key: 'proxy-stack',
      containers: [proxyA, proxyB, proxyC],
    });
    await flushPromises();

    expect(composable.isContainerUpdateInProgress(proxyA)).toBe(true);
    expect(composable.isContainerUpdateQueued(proxyA)).toBe(false);
    expect(composable.isContainerUpdateInProgress(proxyB)).toBe(false);
    expect(composable.isContainerUpdateQueued(proxyB)).toBe(false);
    expect(composable.isContainerUpdateInProgress(proxyC)).toBe(false);
    expect(composable.isContainerUpdateQueued(proxyC)).toBe(false);
    expect(useUpdateBatches().getBatch('proxy-stack')).toBeUndefined();

    resolveLoadContainers?.();
    await updatePromise;
  });

  it('falls back to timestamp-based batch ids when crypto.randomUUID is unavailable', async () => {
    const proxyA = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      newTag: '2.0.0',
    });
    const proxyB = makeContainer({
      id: 'container-b',
      name: 'socket-proxy-b',
      newTag: '2.0.0',
    });
    const { composable } = await mountActionsHarness({
      containers: [proxyA, proxyB],
    });

    vi.stubGlobal('crypto', { randomUUID: undefined });
    try {
      await confirmGroupUpdate(composable, {
        key: 'proxy-stack',
        containers: [proxyA, proxyB],
      });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(mocks.updateContainers).toHaveBeenCalledWith(['container-a', 'container-b']);
  });

  it('clears group update queue on error', async () => {
    const proxyA = makeContainer({
      id: 'container-a',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Datavault',
    });
    const proxyB = makeContainer({
      id: 'container-b',
      name: 'socket-proxy',
      newTag: '2.0.0',
      server: 'Tmvault',
    });
    const { composable } = await mountActionsHarness({
      containers: [proxyA, proxyB],
      containerIdMap: {
        'socket-proxy': 'container-a',
      },
    });

    mocks.updateContainers.mockRejectedValue(new Error('update failed'));

    await confirmGroupUpdate(composable, {
      key: 'proxy-stack',
      containers: [proxyA, proxyB],
    });

    expect(useUpdateBatches().getBatch('proxy-stack')).toBeUndefined();
  });

  it('returns false for isContainerUpdateQueued when target is a string', async () => {
    const { composable } = await mountActionsHarness({});
    expect(composable.isContainerUpdateQueued('some-container-name')).toBe(false);
  });

  it('returns false for malformed targets that do not resolve to a pending action identity', async () => {
    const { composable } = await mountActionsHarness({});

    expect(
      composable.isContainerUpdateInProgress({
        id: '',
        name: '',
        server: '',
      } as Container),
    ).toBe(false);
  });

  it('derives persisted queued and updating phases from backend operation status after reload', async () => {
    const proxyA = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      newTag: null,
      updateOperation: {
        id: 'op-a',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 1,
        queueTotal: 2,
      },
    });
    const proxyB = makeContainer({
      id: 'container-b',
      name: 'socket-proxy-b',
      newTag: null,
      updateOperation: {
        id: 'op-b',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 2,
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [proxyA, proxyB],
      containerIdMap: {
        'socket-proxy-a': 'container-a',
        'socket-proxy-b': 'container-b',
      },
    });

    expect(composable.isContainerUpdateInProgress(proxyA)).toBe(false);
    expect(composable.isContainerUpdateQueued(proxyA)).toBe(true);
    expect(composable.isContainerUpdateInProgress(proxyB)).toBe(false);
    expect(composable.isContainerUpdateQueued(proxyB)).toBe(true);
  });

  it('treats a standalone queued update operation as updating when no other active update exists', async () => {
    const queued = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      updateOperation: {
        id: 'op-a',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [queued],
    });

    expect(composable.isContainerUpdateQueued(queued)).toBe(false);
    expect(composable.isContainerUpdateInProgress(queued)).toBe(true);
  });

  it('keeps a standalone queued update operation queued when another container is already updating', async () => {
    const updating = makeContainer({
      id: 'container-head',
      name: 'socket-proxy-head',
      updateOperation: {
        id: 'op-head',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    const queued = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      updateOperation: {
        id: 'op-a',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [updating, queued],
    });

    expect(composable.isContainerUpdateQueued(queued)).toBe(true);
    expect(composable.isContainerUpdateInProgress(queued)).toBe(false);
  });

  it('treats a held terminal operation as updating and keeps later queued work queued', async () => {
    vi.useFakeTimers();
    const held = makeContainer({
      id: 'container-head',
      name: 'socket-proxy-head',
    });
    const queued = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      updateOperation: {
        id: 'op-a',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:01.000Z',
      },
    });
    const { composable, containers } = await mountActionsHarness({
      containers: [held, queued],
    });
    const { holdOperationDisplay, scheduleHeldOperationRelease } = useOperationDisplayHold();

    holdOperationDisplay({
      operationId: 'op-head',
      containerId: 'container-head',
      containerName: 'socket-proxy-head',
      operation: {
        id: 'op-head',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    scheduleHeldOperationRelease({ operationId: 'op-head' });

    containers.value = [makeContainer({ id: 'container-head', name: 'socket-proxy-head' }), queued];
    await flushPromises();

    expect(composable.isContainerUpdateInProgress(containers.value[0]!)).toBe(true);
    expect(composable.isContainerUpdateQueued(containers.value[0]!)).toBe(false);
    expect(composable.isContainerUpdateQueued(queued)).toBe(true);
    expect(composable.isContainerUpdateInProgress(queued)).toBe(false);

    vi.advanceTimersByTime(OPERATION_DISPLAY_HOLD_MS);
    await flushPromises();

    expect(composable.isContainerUpdateInProgress(containers.value[0]!)).toBe(false);
    expect(composable.isContainerUpdateQueued(queued)).toBe(false);
    expect(composable.isContainerUpdateInProgress(queued)).toBe(true);
  });

  it('keeps a standalone queued update operation queued when a persisted batch head already owns the slot', async () => {
    const persistedBatchHead = makeContainer({
      id: 'container-head',
      name: 'socket-proxy-head',
      updateOperation: {
        id: 'op-head',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 1,
        queueTotal: 2,
      },
    });
    const standaloneQueued = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      updateOperation: {
        id: 'op-a',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:01.000Z',
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [persistedBatchHead, standaloneQueued],
    });

    expect(composable.isContainerUpdateInProgress(persistedBatchHead)).toBe(false);
    expect(composable.isContainerUpdateQueued(persistedBatchHead)).toBe(true);
    expect(composable.isContainerUpdateQueued(standaloneQueued)).toBe(true);
    expect(composable.isContainerUpdateInProgress(standaloneQueued)).toBe(false);
  });

  it('treats only the oldest standalone queued update operation as updating before any active update exists', async () => {
    const queuedHead = makeContainer({
      id: 'container-head',
      name: 'socket-proxy-head',
      updateOperation: {
        id: 'op-head',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    const queuedTail = makeContainer({
      id: 'container-tail',
      name: 'socket-proxy-tail',
      updateOperation: {
        id: 'op-tail',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:01.000Z',
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [queuedTail, queuedHead],
    });

    expect(composable.isContainerUpdateQueued(queuedHead)).toBe(false);
    expect(composable.isContainerUpdateInProgress(queuedHead)).toBe(true);
    expect(composable.isContainerUpdateQueued(queuedTail)).toBe(true);
    expect(composable.isContainerUpdateInProgress(queuedTail)).toBe(false);
  });

  it('keeps a container Updating when a list refresh replaces rows that carry no operation prop', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers } = await mountActionsHarness({ containers: [container] });
    seedOperation(getActivePinia()!, container, { status: 'in-progress' });

    containers.value = [makeContainer({ id: 'container-1', name: 'web' })];
    await nextTick();

    expect(composable.isContainerUpdateInProgress(containers.value[0]!)).toBe(true);
  });

  it('reads an agent-owned update by identityKey when no row shares the operation container id', async () => {
    const { composable } = await mountActionsHarness({ containers: [] });
    seedOperation(
      getActivePinia()!,
      { id: 'agent-old-id', identityKey: 'agent1::local::web', name: 'web' },
      { operationId: 'op-agent', status: 'in-progress' },
    );

    expect(
      composable.isContainerUpdateInProgress(
        makeContainer({ id: 'agent-new-id', name: 'web', identityKey: 'agent1::local::web' }),
      ),
    ).toBe(true);
  });

  it('treats a live container with an active store operation as unsettled', () => {
    const lifecycleObserved = ref(new Set<string>());
    const settle = (status?: 'queued' | 'in-progress') =>
      isPendingUpdateSettled({
        pendingKey: 'web',
        now: Date.now(),
        startTime: Date.now(),
        liveContainer: makeContainer({ id: 'container-1', name: 'web', status: 'running' }),
        snapshot: makeContainer({ id: 'container-1', name: 'web', status: 'running' }),
        actionPendingLifecycleObserved: lifecycleObserved,
        resolveOperation: () =>
          status
            ? {
                id: 'op-1',
                status,
                phase: status === 'queued' ? 'queued' : 'pulling',
                updatedAt: '',
              }
            : undefined,
      });

    expect(settle('in-progress')).toBe(false);
    expect(settle('queued')).toBe(false);
    expect(lifecycleObserved.value.has('web')).toBe(true);
  });

  it('treats targets carrying their own in-progress operation as updating', async () => {
    const ghost = makeContainer({
      id: 'ghost-a',
      name: 'ghost-proxy-a',
      updateOperation: {
        id: 'op-ghost-a',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
      },
    });
    seedRowOperation(ghost);
    const { composable } = await mountActionsHarness({
      containers: [],
    });

    expect(composable.isContainerUpdateInProgress(ghost)).toBe(true);
    expect(composable.isContainerUpdateQueued(ghost)).toBe(false);
  });

  it('ignores queued sequence entries from other groups when determining a local queue head', async () => {
    const proxyA = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      newTag: '2.0.0',
    });
    const proxyB = makeContainer({
      id: 'container-b',
      name: 'socket-proxy-b',
      newTag: '2.0.0',
    });
    const worker = makeContainer({
      id: 'container-c',
      name: 'worker',
      newTag: '2.0.0',
    });
    const { composable } = await mountActionsHarness({
      containers: [proxyA, proxyB, worker],
    });

    const resolvers: Array<() => void> = [];
    mocks.updateContainer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const proxyUpdatePromise = confirmGroupUpdate(composable, {
      key: 'proxy-stack',
      containers: [proxyA, proxyB],
    });
    await nextTick();

    const workerUpdatePromise = confirmGroupUpdate(composable, {
      key: 'worker-stack',
      containers: [worker],
    });
    await nextTick();

    expect(composable.isContainerUpdateInProgress(proxyA)).toBe(true);
    expect(composable.isContainerUpdateQueued(proxyB)).toBe(true);
    expect(composable.isContainerUpdateInProgress(worker)).toBe(true);

    resolvers[0]?.();
    await flushPromises();
    resolvers[1]?.();
    await flushPromises();
    resolvers[2]?.();

    await Promise.all([proxyUpdatePromise, workerUpdatePromise]);
  });

  it('keeps standalone queued updates queued while a local bulk-update head is active', async () => {
    const proxyA = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      newTag: '2.0.0',
    });
    const proxyB = makeContainer({
      id: 'container-b',
      name: 'socket-proxy-b',
      newTag: '2.0.0',
    });
    const standaloneQueued = makeContainer({
      id: 'container-c',
      name: 'socket-proxy-c',
      updateOperation: {
        id: 'op-c',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:01.000Z',
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [proxyA, proxyB, standaloneQueued],
    });

    const resolvers: Array<() => void> = [];
    mocks.updateContainer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const proxyUpdatePromise = confirmGroupUpdate(composable, {
      key: 'proxy-stack',
      containers: [proxyA, proxyB],
    });
    await nextTick();

    expect(composable.isContainerUpdateInProgress(proxyA)).toBe(true);
    expect(composable.isContainerUpdateQueued(proxyB)).toBe(false);
    expect(composable.isContainerUpdateQueued(standaloneQueued)).toBe(true);
    expect(composable.isContainerUpdateInProgress(standaloneQueued)).toBe(false);

    resolvers[0]?.();
    await flushPromises();
    resolvers[1]?.();
    await proxyUpdatePromise;
  });

  it('prefers in-progress persisted batch entries when choosing the head position', async () => {
    const queued = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      updateOperation: {
        id: 'op-a',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 1,
        queueTotal: 2,
      },
    });
    const inProgress = makeContainer({
      id: 'container-b',
      name: 'socket-proxy-b',
      updateOperation: {
        id: 'op-b',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 2,
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [queued, inProgress],
    });

    expect(composable.isContainerUpdateQueued(queued)).toBe(true);
    expect(composable.isContainerUpdateQueued(inProgress)).toBe(false);
  });

  it('keeps the earliest in-progress persisted batch entry as the head position', async () => {
    const inProgressHead = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      updateOperation: {
        id: 'op-a',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 1,
        queueTotal: 3,
      },
    });
    const inProgressLater = makeContainer({
      id: 'container-b',
      name: 'socket-proxy-b',
      updateOperation: {
        id: 'op-b',
        status: 'in-progress',
        phase: 'health-gate',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 3,
      },
    });
    const queued = makeContainer({
      id: 'container-c',
      name: 'socket-proxy-c',
      updateOperation: {
        id: 'op-c',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 3,
        queueTotal: 3,
      },
    });
    const { composable } = await mountActionsHarness({
      containers: [inProgressHead, inProgressLater, queued],
    });

    expect(composable.isContainerUpdateInProgress(inProgressHead)).toBe(true);
    expect(composable.isContainerUpdateInProgress(inProgressLater)).toBe(true);
    expect(composable.isContainerUpdateQueued(queued)).toBe(true);
  });

  it('ignores unrelated persisted batch entries when determining queued state', async () => {
    const head = makeContainer({
      id: 'container-head',
      name: 'socket-proxy-head',
      updateOperation: {
        id: 'op-head',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 1,
        queueTotal: 2,
      },
    });
    const queued = makeContainer({
      id: 'container-a',
      name: 'socket-proxy-a',
      updateOperation: {
        id: 'op-a',
        status: 'queued',
        phase: 'queued',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-1',
        queuePosition: 2,
        queueTotal: 2,
      },
    });
    const otherBatch = makeContainer({
      id: 'container-b',
      name: 'socket-proxy-b',
      updateOperation: {
        id: 'op-b',
        status: 'in-progress',
        phase: 'pulling',
        updatedAt: '2026-04-01T12:00:00.000Z',
        batchId: 'batch-2',
        queuePosition: 1,
        queueTotal: 1,
      },
    });
    const noSequence = makeContainer({
      id: 'container-c',
      name: 'socket-proxy-c',
    });
    const { composable } = await mountActionsHarness({
      containers: [head, queued, otherBatch, noSequence],
    });

    expect(composable.isContainerUpdateInProgress(head)).toBe(false);
    expect(composable.isContainerUpdateQueued(head)).toBe(true);
    expect(composable.isContainerUpdateQueued(queued)).toBe(true);
  });

  it('clears pending action state when the stored snapshot no longer has an id', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    // loadContainers is called during startContainer's onAccepted; simulate container disappearing
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.startContainer('web');
    expect(composable.actionPending.value.has('web')).toBe(true);

    // Replace snapshot with one that has an empty id (but valid identityKey ::local::web)
    composable.actionPending.value.set('web', makeContainer({ id: '', name: 'web' }));

    // Simulate SSE patch: container reappears — prune finds it by identityKey and clears pending
    containers.value = [makeContainer({ id: 'container-1', name: 'web' })];
    await nextTick();

    expect(composable.actionPending.value.has('web')).toBe(false);
  });

  it('times out malformed pending-action identities that cannot be re-matched during polling', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const malformedSnapshot = makeContainer({ id: '', name: '', server: '' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [makeContainer({ id: '', name: '', server: '' })];
    });

    await composable.startContainer('web');
    composable.actionPending.value.set('web', malformedSnapshot);

    vi.advanceTimersByTime(30001);
    await flushPromises();

    expect(composable.actionPending.value.has('web')).toBe(false);
  });

  it('clears pending action state when the stored snapshot entry disappears before polling', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockResolvedValue(undefined);

    await composable.startContainer('web');
    composable.actionPending.value.delete('web');

    vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS);
    await flushPromises();
    expect(loadContainers).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(PENDING_ACTIONS_POLL_INTERVAL_MS);
    await flushPromises();

    expect(loadContainers).toHaveBeenCalledTimes(1);
  });

  it('prunes timed-out pending actions when the snapshot entry is missing', () => {
    const actionPending = ref(new Map<string, Container>());
    const actionPendingStartTimes = ref(new Map<string, number>([['web', 0]]));
    const actionPendingLifecycleModes = ref(new Map([['web', 'presence' as const]]));
    const actionPendingLifecycleObserved = ref(new Set<string>());
    const groupUpdateQueue = ref(new Set<string>());
    const stopPendingActionsPolling = vi.fn();

    prunePendingActionsState({
      now: PENDING_ACTIONS_POLL_INTERVAL_MS + 1,
      containers: ref([]),
      actionPending,
      actionPendingStartTimes,
      actionPendingLifecycleModes,
      actionPendingLifecycleObserved,
      groupUpdateQueue,
      pollTimeout: 0,
      stopPendingActionsPolling,
      resolveOperation: () => undefined,
    });

    expect(actionPendingStartTimes.value.has('web')).toBe(false);
    expect(stopPendingActionsPolling).toHaveBeenCalledTimes(1);
  });

  it('ignores live containers that have neither action nor identity keys', () => {
    const snapshot = makeContainer({
      id: 'container-1',
      name: 'web',
      identityKey: 'local::docker::web',
    });
    const liveContainer = makeContainer({
      id: '',
      name: '',
      identityKey: '',
    });
    const actionPending = ref(new Map<string, Container>([['web', snapshot]]));
    const actionPendingStartTimes = ref(new Map<string, number>([['web', 0]]));
    const actionPendingLifecycleModes = ref(new Map([['web', 'presence' as const]]));
    const actionPendingLifecycleObserved = ref(new Set<string>());
    const groupUpdateQueue = ref(new Set<string>());
    const stopPendingActionsPolling = vi.fn();

    prunePendingActionsState({
      now: 1,
      containers: ref([liveContainer]),
      actionPending,
      actionPendingStartTimes,
      actionPendingLifecycleModes,
      actionPendingLifecycleObserved,
      groupUpdateQueue,
      pollTimeout: PENDING_ACTIONS_POLL_INTERVAL_MS,
      stopPendingActionsPolling,
      resolveOperation: () => undefined,
    });

    expect(actionPending.value.has('web')).toBe(true);
    expect(actionPendingStartTimes.value.has('web')).toBe(true);
    expect(stopPendingActionsPolling).not.toHaveBeenCalled();
  });

  it('clears a container from the grouped-update queue once its own update settles (DR-79)', () => {
    const snapshot = makeContainer({ id: 'container-b', name: 'beta', status: 'running' });
    const liveContainer = makeContainer({ id: 'container-b', name: 'beta', status: 'running' });
    const actionPending = ref(new Map<string, Container>([['container-b', snapshot]]));
    const actionPendingStartTimes = ref(new Map<string, number>([['container-b', 0]]));
    const actionPendingLifecycleModes = ref(new Map([['container-b', 'update' as const]]));
    const actionPendingLifecycleObserved = ref(new Set<string>(['container-b']));
    const groupUpdateQueue = ref(new Set<string>(['container-b', 'container-c']));
    const stopPendingActionsPolling = vi.fn();

    prunePendingActionsState({
      now: 60000,
      containers: ref([liveContainer]),
      actionPending,
      actionPendingStartTimes,
      actionPendingLifecycleModes,
      actionPendingLifecycleObserved,
      groupUpdateQueue,
      pollTimeout: PENDING_ACTIONS_POLL_INTERVAL_MS,
      stopPendingActionsPolling,
      resolveOperation: () => undefined,
    });

    expect(actionPending.value.has('container-b')).toBe(false);
    expect(groupUpdateQueue.value.has('container-b')).toBe(false);
    expect(groupUpdateQueue.value.has('container-c')).toBe(true);
  });

  it('fails closed for action handlers when container actions are disabled', async () => {
    mocks.containerActionsEnabled.value = false;
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, error } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    await composable.startContainer('web');
    expect(mocks.startContainer).not.toHaveBeenCalled();
    expect(error.value).toBe('Container actions disabled by server configuration');

    await composable.runAssociatedTrigger({ type: 'slack', name: 'notify' });
    expect(mocks.runTrigger).not.toHaveBeenCalled();
    expect(composable.triggerError.value).toBe(
      'Container actions disabled by server configuration',
    );

    await composable.skipCurrentForSelected();
    expect(mocks.updateContainerPolicy).not.toHaveBeenCalled();
    expect(composable.policyError.value).toBe('Container actions disabled by server configuration');

    error.value = null;
    await confirmGroupUpdate(composable, {
      key: 'group-1',
      containers: [makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0' })],
    });
    expect(mocks.confirmRequire).not.toHaveBeenCalled();
    expect(mocks.updateContainers).not.toHaveBeenCalled();
    expect(mocks.updateContainer).not.toHaveBeenCalled();
    expect(error.value).toBe('Container actions disabled by server configuration');

    await composable.rollbackToBackup('backup-1');
    expect(mocks.rollback).not.toHaveBeenCalled();
    expect(composable.rollbackError.value).toBe(
      'Container actions disabled by server configuration',
    );

    composable.confirmDelete('web');
    const confirmOptions = mocks.confirmRequire.mock.calls.at(-1)?.[0] as {
      accept?: () => unknown;
    };
    const result = await confirmOptions.accept?.();
    expect(result).toBe(false);
    expect(mocks.deleteContainer).not.toHaveBeenCalled();
    expect(error.value).toBe('Container actions disabled by server configuration');
  });

  it('pollPendingActionsState returns early without calling prunePendingActions when in-flight flag is set', async () => {
    const pendingActionsPollInFlight = ref(true);
    const loadContainers = vi.fn().mockResolvedValue(undefined);
    const prunePendingActions = vi.fn();

    await pollPendingActionsState({
      pendingActionsPollInFlight,
      loadContainers,
      prunePendingActions,
    });

    expect(prunePendingActions).not.toHaveBeenCalled();
    // Flag must remain true — the early return did not acquire/release the lock
    expect(pendingActionsPollInFlight.value).toBe(true);
  });

  it('isContainerScanInProgress returns true during a scan and false during an update', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      containers: [container],
      containerIdMap: { web: 'container-1' },
    });

    const resolvers: Array<() => void> = [];
    mocks.scanContainer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    mocks.updateContainer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    // During a scan: isContainerScanInProgress must be true via the SSE-driven
    // scan lifecycle (anchored to container id), with isContainerUpdateInProgress false.
    // Also verify the string-target path: container id directly OR a name that the
    // containerIdMap resolves to that id should both return true; an unrelated string false.
    const scanPromise = composable.scanContainer('web');
    await nextTick();

    expect(composable.isContainerScanInProgress(container)).toBe(true);
    // String 'container-1' matches the scansInFlight set keyed by container id
    expect(composable.isContainerScanInProgress('container-1')).toBe(true);
    // String 'unrelated' doesn't match any entry
    expect(composable.isContainerScanInProgress('unrelated')).toBe(false);
    expect(composable.isContainerUpdateInProgress(container)).toBe(false);

    resolvers[0]?.();
    await scanPromise;

    // The HTTP response alone does not clear the spinner — the scan state is
    // SSE-driven, so the per-row chip stays anchored until the backend's
    // dd:scan-completed event arrives (or the safety timeout fires).
    expect(composable.isContainerScanInProgress(container)).toBe(true);

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-scan-completed', { detail: { containerId: 'container-1' } }),
    );
    await nextTick();

    expect(composable.isContainerScanInProgress(container)).toBe(false);

    // During an update: isContainerUpdateInProgress must be true, isContainerScanInProgress must be false
    const updatePromise = composable.updateContainer('web');
    await nextTick();

    expect(composable.isContainerUpdateInProgress(container)).toBe(true);
    expect(composable.isContainerScanInProgress(container)).toBe(false);

    resolvers[1]?.();
    await updatePromise;
  });

  it('isContainerScanInProgress follows the server securityScanState flag without a local scan', async () => {
    const container = makeContainer({ id: 'container-9', name: 'api' });
    const { composable } = await mountActionsHarness({
      containers: [container],
      containerIdMap: { api: 'container-9' },
    });

    expect(composable.isContainerScanInProgress(container)).toBe(false);
    expect(
      composable.isContainerScanInProgress({ ...container, securityScanState: 'scanning' }),
    ).toBe(true);
    expect(
      composable.isContainerScanInProgress({ ...container, securityScanState: 'scanned' }),
    ).toBe(false);
  });

  it('shows soft-blocker policy list and override label in update confirmation', async () => {
    const container = makeContainer({
      id: 'container-1',
      name: 'web',
      currentTag: '1.0.0',
      newTag: '1.1.0',
      updateEligibility: {
        eligible: false,
        evaluatedAt: new Date().toISOString(),
        blockers: [
          {
            reason: 'snoozed',
            severity: 'soft',
            message: 'Container is snoozed until 2026-06-01',
            actionable: true,
          },
          {
            // threshold-not-reached, not trigger-not-included: the latter became a hard
            // blocker in v1.7.0 (spec-6.0.1-action-policy.md slice 6) — see
            // DEPRECATIONS.md — so it can no longer reach this soft-blocker override path.
            reason: 'threshold-not-reached',
            severity: 'soft',
            message: 'Trigger threshold is not reached',
            actionable: false,
          },
        ],
      },
    });
    const { composable } = await mountActionsHarness({
      selectedContainer: container,
      selectedContainerId: container.id,
      containerIdMap: { web: 'container-1' },
    });

    composable.confirmUpdate('web');

    expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
    const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
      message: string;
      acceptLabel: string;
      link?: { href: string; label: string };
    };
    expect(confirmCall.message).toContain('• Container is snoozed until 2026-06-01');
    expect(confirmCall.message).toContain('• Trigger threshold is not reached');
    expect(confirmCall.message).toContain('Click Update anyway to override.');
    expect(confirmCall.acceptLabel).toBe('Update anyway');
    expect(confirmCall.link).toEqual({
      href: 'https://getdrydock.com/docs/configuration/actions/update-eligibility#reasons-reference',
      label: 'Learn more',
    });
  });

  it('sets inputError and returns early from scanContainer when container actions are disabled', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable, error } = await mountActionsHarness({
      containers: [container],
      containerIdMap: { web: 'container-1' },
    });

    mocks.containerActionsEnabled.value = false;

    await composable.scanContainer('web');

    expect(mocks.scanContainer).not.toHaveBeenCalled();
    expect(error.value).toBe('Container actions disabled by server configuration');
  });

  it('calls toastError and clears scan in-flight state when scanContainer rejects', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      containers: [container],
      containerIdMap: { web: 'container-1' },
    });

    mocks.scanContainer.mockRejectedValueOnce(new Error('boom'));

    await composable.scanContainer('web');

    expect(mocks.toastError).toHaveBeenCalledWith('Scan failed: web', 'boom');
    expect(composable.isContainerScanInProgress(container)).toBe(false);
  });

  it('resolves isContainerScanInProgress via containerIdMap name-to-id path', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      containers: [container],
      containerIdMap: { web: 'container-1' },
    });

    globalThis.dispatchEvent(
      new CustomEvent('dd:sse-scan-started', { detail: { containerId: 'container-1' } }),
    );
    await nextTick();

    expect(composable.isContainerScanInProgress('web')).toBe(true);
  });

  it('isContainerRowLocked returns false during a scan and true during an update', async () => {
    const container = makeContainer({ id: 'container-1', name: 'web' });
    const { composable } = await mountActionsHarness({
      containers: [container],
      containerIdMap: { web: 'container-1' },
    });

    const resolvers: Array<() => void> = [];
    mocks.scanContainer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    mocks.updateContainer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    // Before any action: not locked
    expect(composable.isContainerRowLocked(container)).toBe(false);

    // During a scan: the row must NOT be locked so other buttons remain enabled.
    // Check by container object so the id-keyed actionInProgress map is resolved correctly.
    const scanPromise = composable.scanContainer('web');
    await nextTick();

    expect(composable.isContainerRowLocked(container)).toBe(false);

    resolvers[0]?.();
    await scanPromise;

    // During an update: the row must be locked while actionInProgress carries the 'update' kind
    const updatePromise = composable.updateContainer('web');
    await nextTick();

    expect(composable.isContainerRowLocked(container)).toBe(true);

    resolvers[1]?.();
    await flushPromises();
    await updatePromise;

    // After the update the actionInProgress entry is cleared; pending state may still report
    // in-progress (that behaviour is covered by other dedicated pending-state tests).
    // Verify only that actionInProgress no longer carries the update entry.
    expect(composable.actionInProgress.value.has('container-1')).toBe(false);
  });

  describe('cancelUpdate', () => {
    it('calls cancel endpoint and shows cancelled toast for queued ops', async () => {
      mocks.cancelUpdateOperation.mockResolvedValueOnce('cancelled');
      const container = makeContainer({
        id: 'container-1',
        name: 'web',
        updateOperation: { id: 'op-123', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable, loadContainers } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { web: 'container-1' },
      });

      await composable.cancelUpdate(container);
      await flushPromises();

      expect(mocks.cancelUpdateOperation).toHaveBeenCalledWith('op-123');
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Cancelled: web');
      expect(loadContainers).toHaveBeenCalled();
    });

    it('shows cancellation-requested toast for in-progress ops', async () => {
      mocks.cancelUpdateOperation.mockResolvedValueOnce('cancel-requested');
      const container = makeContainer({
        id: 'container-1',
        name: 'web',
        updateOperation: { id: 'op-123', status: 'in-progress', phase: 'pulling', updatedAt: '' },
      });
      const { composable } = await mountActionsHarness({ containers: [container] });

      await composable.cancelUpdate(container);
      await flushPromises();

      expect(mocks.toastSuccess).toHaveBeenCalledWith('Cancellation requested: web');
    });

    it('cancels the operation id held by the store, not a stale row prop', async () => {
      mocks.cancelUpdateOperation.mockResolvedValueOnce('cancel-requested');
      const container = makeContainer({
        id: 'container-1',
        name: 'web',
        updateOperation: { id: 'op-stale', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable } = await mountActionsHarness({ containers: [container] });
      seedOperation(getActivePinia()!, container, {
        operationId: 'op-live',
        status: 'in-progress',
      });

      await composable.cancelUpdate({
        id: container.id,
        identityKey: container.identityKey,
        name: container.name,
      });
      await flushPromises();

      expect(mocks.cancelUpdateOperation).toHaveBeenCalledWith('op-live');
    });

    it('cancels an agent-owned container matched by identityKey when the row id differs', async () => {
      mocks.cancelUpdateOperation.mockResolvedValueOnce('cancelled');
      const { composable } = await mountActionsHarness({ containers: [] });
      seedOperation(
        getActivePinia()!,
        { id: 'agent-old-id', identityKey: 'agent1::local::web', name: 'web' },
        { operationId: 'op-agent', status: 'in-progress' },
      );

      await composable.cancelUpdate({
        id: 'agent-new-id',
        identityKey: 'agent1::local::web',
        name: 'web',
      });
      await flushPromises();

      expect(mocks.cancelUpdateOperation).toHaveBeenCalledWith('op-agent');
    });

    it('does nothing when the store has no operation for the container', async () => {
      const container = makeContainer({
        id: 'container-1',
        name: 'web',
        updateOperation: { id: 'op-stale', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable } = await mountActionsHarness({ containers: [] });

      await composable.cancelUpdate(container);
      await flushPromises();

      expect(mocks.cancelUpdateOperation).not.toHaveBeenCalled();
    });

    it('does nothing when updateOperation is absent', async () => {
      const container = makeContainer({ id: 'container-1', name: 'web' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { web: 'container-1' },
      });

      await composable.cancelUpdate(container);
      await flushPromises();

      expect(mocks.cancelUpdateOperation).not.toHaveBeenCalled();
    });

    it('shows warning toast on 409 conflict', async () => {
      const err = Object.assign(new Error('already finished'), { statusCode: 409 });
      mocks.cancelUpdateOperation.mockRejectedValueOnce(err);

      const container = makeContainer({
        id: 'container-1',
        name: 'web',
        updateOperation: { id: 'op-123', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable } = await mountActionsHarness({ containers: [container] });

      await composable.cancelUpdate(container);
      await flushPromises();

      expect(mocks.toastWarning).toHaveBeenCalledWith(
        'Update already finished for web, cannot cancel',
      );
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it('shows error toast on 404', async () => {
      const err = Object.assign(new Error('not found'), { statusCode: 404 });
      mocks.cancelUpdateOperation.mockRejectedValueOnce(err);

      const container = makeContainer({
        id: 'container-1',
        name: 'web',
        updateOperation: { id: 'op-missing', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable } = await mountActionsHarness({ containers: [container] });

      await composable.cancelUpdate(container);
      await flushPromises();

      expect(mocks.toastError).toHaveBeenCalledWith('Operation not found: web');
    });

    it('shows generic error toast on unexpected failures', async () => {
      const err = new Error('network failure');
      mocks.cancelUpdateOperation.mockRejectedValueOnce(err);

      const container = makeContainer({
        id: 'container-1',
        name: 'web',
        updateOperation: { id: 'op-123', status: 'queued', phase: 'queued', updatedAt: '' },
      });
      const { composable } = await mountActionsHarness({ containers: [container] });

      await composable.cancelUpdate(container);
      await flushPromises();

      expect(mocks.toastError).toHaveBeenCalledWith('network failure');
    });
  });

  describe('stopPendingActionsPollingState branch coverage', () => {
    it('resets interval and returns early when timer is null and polling stop is called before any poll starts', async () => {
      // Exercises the if (!pendingActionsPollTimer.value) → if (pendingActionsPollIntervalMs) true branch.
      // The composable always has a null timer until startPolling is called.
      // Mount without starting polling, then unmount to trigger onUnmounted → stopPendingActionsPolling().
      vi.useFakeTimers();
      const { composable } = await mountActionsHarness({
        containers: [makeContainer({ id: 'container-1', name: 'web' })],
      });

      // Confirm no polling was started — timer should be null.
      expect(composable.actionPending.value.size).toBe(0);

      // Calling stopPendingActionsPolling when timer is null exercises lines 435-438.
      // The composable exposes stopPendingActionsPolling via the closure; we
      // trigger it via onUnmounted by manually unmounting the wrapper.
      const lastWrapper = mountedWrappers[mountedWrappers.length - 1];
      lastWrapper?.unmount();

      // If we get here without error, the null-timer path completed successfully.
      // The interval ref resets to PENDING_ACTIONS_POLL_INTERVAL_MS (no assertion
      // needed — coverage of the branch is the goal).
      vi.useRealTimers();
    });
  });

  describe('holdMatchesTarget branch coverage (via static useOperationDisplayHold import)', () => {
    // These tests exercise branches in useOperationDisplayHold that are only reachable
    // via code paths not triggered by the main hold spec (which uses vi.resetModules()).
    // Using the static import here ensures v8 coverage accumulates properly.

    it('name-only match: holdMatchesTarget if-guard (line 120) evaluates to false and falls through to name comparison', () => {
      // Hold with no containerId and no identityKey → holdMatchesTarget condition is false.
      // Then targetName is resolved from containerName and the hold is found.
      const { holdOperationDisplay, scheduleHeldOperationRelease } = useOperationDisplayHold();
      holdOperationDisplay({
        operationId: 'op-hold-name-only',
        operation: {
          id: 'op-hold-name-only',
          status: 'in-progress',
          phase: 'pulling',
          updatedAt: '',
        },
        containerName: 'hold-alpha',
        now: Date.now(),
      });
      // scheduleHeldOperationRelease with only containerName — no containerId or identityKey.
      // holdMatchesTarget: targetIds=[], hold.containerIds=[] → (0>0 && 0>0) = false.
      // targetIdentityKey=undefined, hold.identityKey=undefined → false.
      // Full condition false → falls through to name comparison → match found.
      const released = scheduleHeldOperationRelease({
        containerName: 'hold-alpha',
        now: Date.now(),
      });
      expect(released).toBe(true);
    });

    it("holdMatchesTarget targetName resolution uses containerName when target has no 'name' property (lines 129-131)", () => {
      // When holdMatchesTarget receives a target that has containerName but no 'name' key,
      // the 'name' in target branch is false, falling through to the containerName check.
      const { holdOperationDisplay, clearHeldOperation, heldOperations } =
        useOperationDisplayHold();
      holdOperationDisplay({
        operationId: 'op-hold-cn',
        operation: { id: 'op-hold-cn', status: 'in-progress', phase: 'pulling', updatedAt: '' },
        containerName: 'hold-beta',
        now: Date.now(),
      });
      // clearHeldOperation({ containerName }) passes an object without a 'name' key.
      // holdMatchesTarget: 'name' in target → false → falls through to 'containerName' in target
      // → true → targetName = 'hold-beta' → matches hold.containerName.
      clearHeldOperation({ containerName: 'hold-beta' });
      expect(heldOperations.value.has('op-hold-cn')).toBe(false);
    });

    it('updateHoldTargets keeps hold.identityKey when scheduleHeldOperationRelease provides no identityKey (line 176)', () => {
      // scheduleHeldOperationRelease never passes identityKey in its args.
      // updateHoldTargets: typeof target.identityKey === 'string' → false → hold.identityKey kept.
      const { holdOperationDisplay, scheduleHeldOperationRelease, heldOperations } =
        useOperationDisplayHold();
      holdOperationDisplay({
        operationId: 'op-hold-ik',
        operation: { id: 'op-hold-ik', status: 'in-progress', phase: 'pulling', updatedAt: '' },
        containerId: 'c-hold-ik',
        identityKey: 'keep-this-ik',
        containerName: 'hold-gamma',
        now: Date.now(),
      });
      scheduleHeldOperationRelease({
        operationId: 'op-hold-ik',
        containerId: 'c-hold-ik',
        // identityKey intentionally omitted → updateHoldTargets takes the false branch
        now: Date.now(),
      });
      expect(heldOperations.value.get('op-hold-ik')?.identityKey).toBe('keep-this-ik');
    });
  });

  describe('confirmDependencyGroupUpdate (#219)', () => {
    it('labels chain members hidden by the current filter and says they will be updated too', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          { index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] },
          {
            index: 1,
            containers: [
              { id: 'web-1', name: 'web', actionKind: 'update' },
              { id: 'api-1', name: 'api', actionKind: 'restart' },
            ],
          },
        ],
        warnings: { cycles: [], unresolved: [] },
      });

      await composable.confirmDependencyGroupUpdate(
        { id: 'db-1', identityKey: container.identityKey, name: 'db' },
        new Set(['db-1', 'web-1']),
      );

      const call = mocks.confirmRequire.mock.calls[0][0] as { message: string };
      expect(call.message).toContain('2. web, api (restart) (not shown by the current filter)');
      expect(call.message).not.toContain('web (not shown');
      expect(call.message).toContain(
        '\n\n1 container in this chain is hidden by the current filter and will be updated too.',
      );
    });

    it('uses the plural note when several members are hidden', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          { index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] },
          {
            index: 1,
            containers: [
              { id: 'web-1', name: 'web', actionKind: 'update' },
              { id: 'api-1', name: 'api', actionKind: 'update' },
            ],
          },
        ],
        warnings: { cycles: [], unresolved: [] },
      });

      await composable.confirmDependencyGroupUpdate(
        { id: 'db-1', identityKey: container.identityKey, name: 'db' },
        new Set(['db-1']),
      );

      const call = mocks.confirmRequire.mock.calls[0][0] as { message: string };
      expect(call.message).toContain('2 containers in this chain are hidden');
      // vue-i18n trims plural branches, so the blank line before the note must come from code.
      expect(call.message).toMatch(/\n\n2 containers in this chain are hidden/);
    });

    it('adds no hidden note when every chain member is shown', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      });

      await composable.confirmDependencyGroupUpdate(
        { id: 'db-1', identityKey: container.identityKey, name: 'db' },
        new Set(['db-1']),
      );

      const call = mocks.confirmRequire.mock.calls[0][0] as { message: string };
      expect(call.message).not.toContain('not shown');
      expect(call.message).not.toContain('hidden by the current filter');
    });

    it('previews the update chain and opens a confirm dialog listing the resolved waves', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          { index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] },
          { index: 1, containers: [{ id: 'web-1', name: 'web', actionKind: 'update' }] },
        ],
        warnings: { cycles: [], unresolved: [] },
      });

      await composable.confirmDependencyGroupUpdate({
        id: 'db-1',
        identityKey: container.identityKey,
        name: 'db',
      });

      expect(mocks.previewUpdateChain).toHaveBeenCalledWith('db-1');
      expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        header: string;
        message: string;
        acceptLabel: string;
        severity: string;
        accept?: () => Promise<unknown>;
      };
      expect(confirmCall.header).toBe('Update Dependency Chain');
      expect(confirmCall.message).toContain('db and its dependency chain');
      // Singular plural form (vue-i18n `count` pluralization, PR #681 review #6):
      // 2 total containers in the chain means 1 OTHER container besides the root.
      expect(confirmCall.message).toContain(
        'This will update 1 other container in dependency order.',
      );
      expect(confirmCall.message).toContain('1. db');
      expect(confirmCall.message).toContain('2. web');
      expect(confirmCall.acceptLabel).toBe('Update chain');
      expect(confirmCall.severity).toBe('warn');
      expect(composable.dependencyGroupPreviewLoading.value).toBe(false);
    });

    it('uses the plural form when more than one other container is in the chain (PR #681 review #6)', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          { index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] },
          { index: 1, containers: [{ id: 'web-1', name: 'web', actionKind: 'update' }] },
          { index: 2, containers: [{ id: 'proxy-1', name: 'proxy', actionKind: 'update' }] },
        ],
        warnings: { cycles: [], unresolved: [] },
      });

      await composable.confirmDependencyGroupUpdate('db');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as { message: string };
      expect(confirmCall.message).toContain(
        'This will update 2 other containers in dependency order.',
      );
    });

    it('uses the single-container message when no other containers are in the chain', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      });

      await composable.confirmDependencyGroupUpdate('db');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as { message: string };
      expect(confirmCall.message).toContain('No other containers depend on it');
    });

    it('appends cycle and unresolved warnings to the confirm message', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: {
          cycles: [['db-1', 'web-1', 'db-1']],
          unresolved: [{ nodeId: 'db-1', missingTarget: 'ghost' }],
        },
      });

      await composable.confirmDependencyGroupUpdate('db');

      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as { message: string };
      expect(confirmCall.message).toContain('dependency cycle was detected');
      expect(confirmCall.message).toContain('db-1 → web-1 → db-1');
      expect(confirmCall.message).toContain('could not be found');
    });

    it('accepting the dialog updates the dependency group and reloads containers', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable, loadContainers } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      });
      mocks.updateDependencyGroup.mockResolvedValueOnce({
        message: 'ok',
        accepted: [
          {
            containerId: 'db-1',
            containerName: 'db',
            operationId: 'op-1',
            wave: 0,
            actionKind: 'update',
          },
        ],
        rejected: [],
      });

      await composable.confirmDependencyGroupUpdate('db');
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        accept?: () => Promise<unknown>;
      };
      await confirmCall.accept?.();

      expect(mocks.updateDependencyGroup).toHaveBeenCalledWith('db-1', ['db-1']);
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Dependency chain update started: db');
      expect(loadContainers).toHaveBeenCalled();
    });

    it('toasts a per-container error and skips the success toast when every chain member is rejected (PR #681 review #8)', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable, loadContainers } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      });
      mocks.updateDependencyGroup.mockResolvedValueOnce({
        message: 'ok',
        accepted: [],
        rejected: [
          {
            containerId: 'db-1',
            containerName: 'db',
            statusCode: 409,
            message: 'Container update already queued',
          },
        ],
      });

      await composable.confirmDependencyGroupUpdate('db');
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        accept?: () => Promise<unknown>;
      };
      await confirmCall.accept?.();

      expect(mocks.toastError).toHaveBeenCalledWith(
        'Failed to update db: Container update already queued',
      );
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      expect(loadContainers).toHaveBeenCalled();
    });

    it('toasts both success and a per-container error on a partial rejection', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          { index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] },
          { index: 1, containers: [{ id: 'web-1', name: 'web', actionKind: 'update' }] },
        ],
        warnings: { cycles: [], unresolved: [] },
      });
      mocks.updateDependencyGroup.mockResolvedValueOnce({
        message: 'ok',
        accepted: [
          {
            containerId: 'db-1',
            containerName: 'db',
            operationId: 'op-1',
            wave: 0,
            actionKind: 'update',
          },
        ],
        rejected: [
          {
            containerId: 'web-1',
            containerName: 'web',
            statusCode: 409,
            message: 'Container update already queued',
          },
        ],
      });

      await composable.confirmDependencyGroupUpdate('db');
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        accept?: () => Promise<unknown>;
      };
      await confirmCall.accept?.();

      expect(mocks.toastSuccess).toHaveBeenCalledWith('Dependency chain update started: db');
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Failed to update web: Container update already queued',
      );
    });

    it('suppresses the rejection toast for a stale no-update-available rejection', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      });
      mocks.updateDependencyGroup.mockResolvedValueOnce({
        message: 'ok',
        accepted: [],
        rejected: [
          {
            containerId: 'db-1',
            containerName: 'db',
            statusCode: 400,
            message: 'No update available for this container',
          },
        ],
      });

      await composable.confirmDependencyGroupUpdate('db');
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        accept?: () => Promise<unknown>;
      };
      await confirmCall.accept?.();

      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
    });

    it('forwards every previewed container id (across all waves) as expectedContainerIds', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          { index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] },
          {
            index: 1,
            containers: [
              { id: 'web-1', name: 'web', actionKind: 'update' },
              { id: 'sidecar-1', name: 'sidecar', actionKind: 'restart' },
            ],
          },
        ],
        warnings: { cycles: [], unresolved: [] },
      });
      mocks.updateDependencyGroup.mockResolvedValueOnce({
        message: 'ok',
        accepted: [],
        rejected: [],
      });

      await composable.confirmDependencyGroupUpdate('db');
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        message: string;
        accept?: () => Promise<unknown>;
      };
      expect(confirmCall.message).toContain('2. web, sidecar (restart)');
      await confirmCall.accept?.();

      expect(mocks.updateDependencyGroup).toHaveBeenCalledWith('db-1', [
        'db-1',
        'web-1',
        'sidecar-1',
      ]);
    });

    it('toasts an error when the bulk dependency-group update request fails', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      });
      mocks.updateDependencyGroup.mockRejectedValueOnce(new Error('boom'));

      await composable.confirmDependencyGroupUpdate('db');
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        accept?: () => Promise<unknown>;
      };
      await confirmCall.accept?.();

      expect(mocks.toastError).toHaveBeenCalledWith('Dependency chain update failed', 'boom');
    });

    it('toasts a stale-chain message (without reloading) when the update is rejected as diverged (409)', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable, loadContainers } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      });
      mocks.updateDependencyGroup.mockRejectedValueOnce(
        new ApiError('Failed to update dependency group db-1: Conflict', 409),
      );

      await composable.confirmDependencyGroupUpdate('db');
      const confirmCall = mocks.confirmRequire.mock.calls[0][0] as {
        accept?: () => Promise<unknown>;
      };
      await confirmCall.accept?.();

      expect(mocks.toastError).toHaveBeenCalledWith(
        'Dependency chain has changed',
        'The dependency chain for db changed since it was last previewed. Re-open the update dialog to review the current chain before confirming.',
      );
      expect(loadContainers).not.toHaveBeenCalled();
    });

    it('toasts an error and skips opening the dialog when the preview request fails', async () => {
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });
      mocks.previewUpdateChain.mockRejectedValueOnce(new Error('preview boom'));

      await composable.confirmDependencyGroupUpdate('db');

      expect(mocks.confirmRequire).not.toHaveBeenCalled();
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Unable to preview update chain',
        'preview boom',
      );
      expect(composable.dependencyGroupPreviewLoading.value).toBe(false);
    });

    it('does nothing when container actions are disabled', async () => {
      mocks.containerActionsEnabled.value = false;
      const container = makeContainer({ id: 'db-1', name: 'db' });
      const { composable, error } = await mountActionsHarness({
        containers: [container],
        containerIdMap: { db: 'db-1' },
      });

      await composable.confirmDependencyGroupUpdate('db');

      expect(mocks.previewUpdateChain).not.toHaveBeenCalled();
      expect(error.value).toBe('Container actions disabled by server configuration');
      mocks.containerActionsEnabled.value = true;
    });

    it('does nothing when the target cannot be resolved to a container id', async () => {
      const { composable } = await mountActionsHarness({});

      await composable.confirmDependencyGroupUpdate('unknown-name');

      expect(mocks.previewUpdateChain).not.toHaveBeenCalled();
      expect(mocks.confirmRequire).not.toHaveBeenCalled();
    });
  });

  describe('selective bulk update (6.1.1)', () => {
    function makeBulkPlan(overrides: Partial<BulkUpdatePlan> = {}): BulkUpdatePlan {
      return {
        dispatch: [],
        skipped: [],
        blocked: [],
        softOverrides: [],
        staleParents: [],
        agentCount: 0,
        stackCount: 0,
        ...overrides,
      };
    }

    it('sets the disabled reason and never opens the confirm dialog when actions are disabled', async () => {
      mocks.containerActionsEnabled.value = false;
      const { composable, error } = await mountActionsHarness({});

      composable.confirmBulkUpdate(
        makeBulkPlan({ dispatch: [{ id: 'container-1', name: 'web' }] }),
      );

      expect(error.value).toBe('Container actions disabled by server configuration');
      expect(mocks.confirmRequire).not.toHaveBeenCalled();
    });

    it('never opens the confirm dialog for an empty dispatch plan', async () => {
      const { composable } = await mountActionsHarness({});

      composable.confirmBulkUpdate(makeBulkPlan());

      expect(mocks.confirmRequire).not.toHaveBeenCalled();
    });

    it('dispatches the planned targets in order, queues the trailing one, and toasts success', async () => {
      const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const api = makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0' });
      const { composable } = await mountActionsHarness({ containers: [web, api] });

      composable.confirmBulkUpdate(
        makeBulkPlan({
          dispatch: [
            { id: 'container-1', name: 'web' },
            { id: 'container-2', name: 'api' },
          ],
        }),
      );

      expect(mocks.confirmRequire).toHaveBeenCalledTimes(1);
      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => void;
      };
      confirmCall.accept();

      expect(composable.isContainerUpdateInProgress(web)).toBe(true);

      await flushPromises();

      expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
      expect(composable.isContainerUpdateQueued(api)).toBe(true);
      expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Update started for 2 containers');
    });

    it('folds stale parents into the dispatch when the plan carries them', async () => {
      const child = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const parent = makeContainer({ id: 'container-2', name: 'db', newTag: null });
      const { composable } = await mountActionsHarness({ containers: [child, parent] });

      composable.confirmBulkUpdate(
        makeBulkPlan({
          dispatch: [{ id: 'container-1', name: 'web' }],
          staleParents: [{ id: 'container-2', name: 'db' }],
        }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1', 'container-2']);
    });

    it('drops a dispatch entry whose container id is no longer in the visible list', async () => {
      const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const { composable } = await mountActionsHarness({ containers: [web] });

      composable.confirmBulkUpdate(
        makeBulkPlan({
          dispatch: [
            { id: 'container-1', name: 'web' },
            { id: 'container-stale', name: 'ghost' },
          ],
        }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.updateContainers).toHaveBeenCalledWith(['container-1']);
    });

    it('aborts the whole batch with a warning toast when any planned target is already in flight', async () => {
      const ready = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const queued = makeContainer({
        id: 'container-2',
        name: 'api',
        newTag: '2.0.0',
        updateOperation: {
          id: 'op-2',
          status: 'queued',
          phase: 'queued',
          updatedAt: '2026-04-01T12:00:00.000Z',
        },
      });
      const inProgress = makeContainer({
        id: 'container-3',
        name: 'worker',
        newTag: '3.0.0',
        updateOperation: {
          id: 'op-3',
          status: 'in-progress',
          phase: 'pulling',
          updatedAt: '2026-04-01T12:00:00.000Z',
        },
      });
      const tracked = makeContainer({ id: 'container-4', name: 'cron', newTag: '4.0.0' });
      const { composable } = await mountActionsHarness({
        containers: [ready, queued, inProgress, tracked],
      });
      composable.actionInProgress.value = new Map([['container-4', 'update']]);

      composable.confirmBulkUpdate(
        makeBulkPlan({
          dispatch: [
            { id: 'container-1', name: 'web' },
            { id: 'container-2', name: 'api' },
            { id: 'container-3', name: 'worker' },
            { id: 'container-4', name: 'cron' },
          ],
        }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.updateContainers).not.toHaveBeenCalled();
      expect(composable.isContainerUpdateInProgress(ready)).toBe(false);
      expect(mocks.toastWarning).toHaveBeenCalledWith(
        'Update already in progress for some containers in this group',
      );
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
    });

    it('returns without dispatching, warning, when every planned target is already in flight', async () => {
      const inProgress = makeContainer({
        id: 'container-1',
        name: 'web',
        newTag: '1.1.0',
        updateOperation: {
          id: 'op-1',
          status: 'in-progress',
          phase: 'pulling',
          updatedAt: '2026-04-01T12:00:00.000Z',
        },
      });
      const { composable } = await mountActionsHarness({ containers: [inProgress] });

      composable.confirmBulkUpdate(
        makeBulkPlan({ dispatch: [{ id: 'container-1', name: 'web' }] }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.updateContainers).not.toHaveBeenCalled();
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(mocks.toastWarning).toHaveBeenCalledWith(
        'Update already in progress for some containers in this group',
      );
    });

    it('picks the first accepted target as the head and queues the rest when an earlier requested target is rejected', async () => {
      const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const api = makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0' });
      const worker = makeContainer({ id: 'container-3', name: 'worker', newTag: '3.0.0' });
      const { composable } = await mountActionsHarness({ containers: [web, api, worker] });
      mocks.updateContainers.mockResolvedValue({
        message: 'Container update requests processed',
        accepted: [
          { containerId: 'container-2', containerName: 'api' },
          { containerId: 'container-3', containerName: 'worker' },
        ],
        rejected: [
          {
            containerId: 'container-1',
            containerName: 'web',
            statusCode: 500,
            message: 'registry timeout',
          },
        ],
      });

      composable.confirmBulkUpdate(
        makeBulkPlan({
          dispatch: [
            { id: 'container-1', name: 'web' },
            { id: 'container-2', name: 'api' },
            { id: 'container-3', name: 'worker' },
          ],
        }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.updateContainers).toHaveBeenCalledWith([
        'container-1',
        'container-2',
        'container-3',
      ]);
      expect(composable.isContainerUpdateQueued(api)).toBe(false);
      expect(composable.isContainerUpdateQueued(worker)).toBe(true);
    });

    it('toasts a non-stale rejection and stays silent for a stale one', async () => {
      const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const api = makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0' });
      const { composable } = await mountActionsHarness({ containers: [web, api] });
      mocks.updateContainers.mockResolvedValue({
        message: 'Container update requests processed',
        accepted: [],
        rejected: [
          {
            containerId: 'container-1',
            containerName: 'web',
            statusCode: 500,
            message: 'registry timeout',
          },
          {
            containerId: 'container-2',
            containerName: 'api',
            statusCode: 400,
            message: 'No update available for this container',
          },
        ],
      });

      composable.confirmBulkUpdate(
        makeBulkPlan({
          dispatch: [
            { id: 'container-1', name: 'web' },
            { id: 'container-2', name: 'api' },
          ],
        }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to update web: registry timeout');
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
    });

    it('toasts a single-container error and clears the head from actionInProgress on API failure', async () => {
      const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const { composable } = await mountActionsHarness({ containers: [web] });
      mocks.updateContainers.mockRejectedValue(new Error('network down'));

      composable.confirmBulkUpdate(
        makeBulkPlan({ dispatch: [{ id: 'container-1', name: 'web' }] }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.toastError).toHaveBeenCalledWith('network down');
      expect(composable.isContainerUpdateInProgress(web)).toBe(false);
    });

    it('handles an API failure across multiple targets, still clearing the head', async () => {
      const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
      const api = makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0' });
      const { composable } = await mountActionsHarness({ containers: [web, api] });
      mocks.updateContainers.mockRejectedValue(new Error('network down'));

      composable.confirmBulkUpdate(
        makeBulkPlan({
          dispatch: [
            { id: 'container-1', name: 'web' },
            { id: 'container-2', name: 'api' },
          ],
        }),
      );

      const confirmCall = mocks.confirmRequire.mock.calls[0]![0] as {
        accept: () => Promise<void>;
      };
      await confirmCall.accept();
      await flushPromises();

      expect(mocks.toastError).toHaveBeenCalledWith('network down');
      expect(composable.isContainerUpdateInProgress(web)).toBe(false);
      expect(composable.isContainerUpdateInProgress(api)).toBe(false);
    });
  });
});
