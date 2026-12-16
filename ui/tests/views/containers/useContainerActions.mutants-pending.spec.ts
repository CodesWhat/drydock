import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import { setI18nLocale } from '@/boot/i18n';
import { resetDependencyGraphState } from '@/composables/useDependencyGraph';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import { _resetScanLifecycleStateForTests, useScanLifecycle } from '@/composables/useScanLifecycle';
import { useUpdateBatches } from '@/composables/useUpdateBatches';
import { useOperationStore } from '@/stores/operations';
import type { Container } from '@/types/container';
import {
  isPendingUpdateSettled,
  PENDING_ACTIONS_POLL_INTERVAL_MS,
  pollPendingActionsState,
  prunePendingActionsState,
} from '@/views/containers/useContainerActions';
import {
  DISABLED_REASON,
  installMockDefaults,
  makeContainer,
  mocks,
  mountActionsHarness,
  seedActiveOperation,
  unmountAll,
} from '../../helpers/containerActionsMutants';

vi.mock('@/composables/useConfirmDialog', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.confirmDialogModule;
});
vi.mock('@/services/backup', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.backupServiceModule;
});
vi.mock('@/services/container', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.containerServiceModule;
});
vi.mock('@/services/container-actions', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.containerActionsServiceModule;
});
vi.mock('@/services/preview', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.previewServiceModule;
});
vi.mock('@/composables/useToast', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.toastModule;
});
vi.mock('@/composables/useServerFeatures', async () => {
  const m = await import('../../helpers/containerActionsMutantMocks');
  return m.serverFeaturesModule;
});

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const noOperation = () => undefined;

beforeEach(() => {
  setActivePinia(createPinia());
  setI18nLocale('en');
  vi.useRealTimers();
  vi.resetAllMocks();
  _resetScanLifecycleStateForTests();
  useOperationDisplayHold().clearAllOperationDisplayHolds();
  useUpdateBatches().batches.value = new Map();
  resetDependencyGraphState();
  installMockDefaults();
});

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe('useContainerActions mutants: pending-action presence checks', () => {
  it('reports updating when a pending action is stored under the target key but its snapshot identity differs', async () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const { composable } = await mountActionsHarness({ containers: [web] });
    composable.actionPending.value.set(
      'c1',
      makeContainer({ id: 'c9', name: 'renamed', identityKey: '::local::renamed' }),
    );

    expect(composable.isContainerUpdateInProgress(web)).toBe(true);
  });

  it('reports updating when the pending snapshot shares the target identity under another key', async () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const { composable } = await mountActionsHarness({ containers: [web] });
    composable.actionPending.value.set(
      'old-id',
      makeContainer({ id: 'old-id', name: 'web', identityKey: web.identityKey }),
    );

    expect(composable.isContainerUpdateInProgress(web)).toBe(true);
  });

  it('does not report updating for an object target whose identity differs from every pending snapshot', async () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const { composable } = await mountActionsHarness({ containers: [web] });
    composable.actionPending.value.set('c2', makeContainer({ id: 'c2', name: 'db' }));

    expect(composable.isContainerUpdateInProgress(web)).toBe(false);
  });

  it('matches a string target against pending snapshots by name only', async () => {
    const { composable } = await mountActionsHarness();
    composable.actionPending.value.set('c2', makeContainer({ id: 'c2', name: 'db' }));

    expect(composable.isContainerUpdateInProgress('web')).toBe(false);
    expect(composable.isContainerUpdateInProgress('db')).toBe(true);
  });

  it('never matches an empty identity against empty-identity pending snapshots', async () => {
    const { composable } = await mountActionsHarness();
    const blank = makeContainer({ id: '', name: '', identityKey: '' });
    composable.actionPending.value.set('some-key', blank);

    expect(composable.isContainerUpdateInProgress(blank)).toBe(false);
    expect(composable.isContainerUpdateInProgress('')).toBe(false);
  });

  it('reports a name as updating when any listed container with that name has an in-progress update', async () => {
    const idle = makeContainer({ id: 'c0', name: 'idle' });
    const web = makeContainer({ id: 'c1', name: 'web' });
    seedActiveOperation(web, 'in-progress');
    const { composable } = await mountActionsHarness({ containers: [idle, web] });

    expect(composable.isContainerUpdateInProgress('web')).toBe(true);
    expect(composable.isContainerUpdateInProgress('idle')).toBe(false);
  });

  it('keeps a standalone queued update reading as updating while only its own lifecycle action is tracked', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web' });
    seedActiveOperation(web, 'queued');
    const { composable } = await mountActionsHarness({ containers: [web] });
    composable.actionInProgress.value = new Map([['container-1', 'lifecycle']]);

    expect(composable.isContainerUpdateInProgress(web)).toBe(true);
  });

  it('reads a tracked update action by name for a string target', async () => {
    const { composable } = await mountActionsHarness();
    composable.actionInProgress.value = new Map([['web', 'update']]);

    expect(composable.isContainerUpdateInProgress('web')).toBe(true);
  });

  it('reads a tracked scan action by name for a string target', async () => {
    const { composable } = await mountActionsHarness();
    composable.actionInProgress.value = new Map([['web', 'scan']]);

    expect(composable.isContainerScanInProgress('web')).toBe(true);
    expect(composable.isContainerScanInProgress('db')).toBe(false);
  });
});

describe('useContainerActions mutants: queued and scan state', () => {
  it('is not queued while another action is tracked for the container', async () => {
    const web = makeContainer({ id: 'container-1', name: 'web' });
    seedActiveOperation(web, 'queued', { batchId: 'batch-1', queuePosition: 2, queueTotal: 3 });
    const { composable } = await mountActionsHarness({ containers: [web] });
    expect(composable.isContainerUpdateQueued(web)).toBe(true);

    composable.actionInProgress.value = new Map([['container-1', 'lifecycle']]);

    expect(composable.isContainerUpdateQueued(web)).toBe(false);
  });

  it('is not queued once its operation is in progress even if the client-side group queue still lists it', async () => {
    const a = makeContainer({ id: 'a', name: 'a', newTag: '2.0.0' });
    const b = makeContainer({ id: 'b', name: 'b', newTag: '2.0.0' });
    const { composable } = await mountActionsHarness({ containers: [a, b] });
    composable.updateAllInGroup({ key: 'stack', containers: [a, b] });
    await mocks.confirmRequire.mock.calls.at(-1)![0].accept();
    expect(composable.isContainerUpdateQueued(b)).toBe(true);

    seedActiveOperation(b, 'in-progress');

    expect(composable.isContainerUpdateQueued(b)).toBe(false);
  });

  it('does not report a mapped container name as scanning when no scan is in flight for its id', async () => {
    const { composable } = await mountActionsHarness({ containerIdMap: { web: 'container-1' } });
    expect(composable.isContainerScanInProgress('web')).toBe(false);

    useScanLifecycle().markScanStarted('container-1');

    expect(composable.isContainerScanInProgress('web')).toBe(true);
  });
});

describe('useContainerActions mutants: isPendingUpdateSettled', () => {
  const GRACE = 6000;

  function settle(
    overrides: Partial<Parameters<typeof isPendingUpdateSettled>[0]> & {
      observedKeys?: string[];
    } = {},
  ) {
    const observed = ref(new Set<string>(overrides.observedKeys ?? []));
    const result = isPendingUpdateSettled({
      pendingKey: 'c1',
      now: 0,
      startTime: 0,
      actionPendingLifecycleObserved: observed,
      resolveOperation: noOperation,
      ...overrides,
    });
    return { result, observed };
  }

  it('is unsettled and records a lifecycle signal when the container is gone and no snapshot exists', () => {
    const { result, observed } = settle();

    expect(result).toBe(false);
    expect(observed.value.has('c1')).toBe(true);
  });

  it.each(['in-progress', 'queued'] as const)(
    'records a lifecycle signal and stays unsettled while the live operation is %s',
    (status) => {
      const web = makeContainer({ id: 'c1' });
      const { result, observed } = settle({
        liveContainer: web,
        snapshot: web,
        now: GRACE * 2,
        resolveOperation: () => ({ status }) as never,
      });

      expect(result).toBe(false);
      expect(observed.value.has('c1')).toBe(true);
    },
  );

  it('records a lifecycle signal when the live status differs from the snapshot', () => {
    const { result, observed } = settle({
      liveContainer: makeContainer({ id: 'c1', status: 'stopped' }),
      snapshot: makeContainer({ id: 'c1', status: 'running' }),
      now: GRACE * 2,
    });

    expect(result).toBe(false);
    expect(observed.value.has('c1')).toBe(true);
  });

  it('uses the live container status as the expected status when there is no snapshot', () => {
    const { result, observed } = settle({
      liveContainer: makeContainer({ id: 'c1' }),
      now: GRACE * 2,
    });

    expect(result).toBe(true);
    expect(observed.value.has('c1')).toBe(false);
  });

  it('settles only once the grace window has fully elapsed when nothing was observed', () => {
    const web = makeContainer({ id: 'c1' });

    expect(settle({ liveContainer: web, snapshot: web, now: GRACE - 1 }).result).toBe(false);
    expect(settle({ liveContainer: web, snapshot: web, now: GRACE }).result).toBe(true);
    expect(settle({ liveContainer: web, snapshot: web, now: 100, startTime: 100 }).result).toBe(
      false,
    );
  });

  it('settles immediately once a lifecycle signal was already observed', () => {
    const web = makeContainer({ id: 'c1' });

    expect(settle({ liveContainer: web, snapshot: web, observedKeys: ['c1'] }).result).toBe(true);
  });
});

describe('useContainerActions mutants: prunePendingActionsState', () => {
  function buildPrune(options: {
    now: number;
    startTimes: Record<string, number>;
    snapshots?: Record<string, Container>;
    modes?: Record<string, 'presence' | 'update'>;
    containers?: Container[];
    queue?: string[];
    pollTimeout?: number;
  }) {
    const actionPending = ref(new Map<string, Container>(Object.entries(options.snapshots ?? {})));
    const actionPendingStartTimes = ref(
      new Map<string, number>(Object.entries(options.startTimes)),
    );
    const actionPendingLifecycleModes = ref(
      new Map<string, 'presence' | 'update'>(Object.entries(options.modes ?? {})),
    );
    const actionPendingLifecycleObserved = ref(new Set<string>());
    const groupUpdateQueue = ref(new Set<string>(options.queue ?? []));
    const stopPendingActionsPolling = vi.fn();
    prunePendingActionsState({
      now: options.now,
      containers: ref(options.containers ?? []),
      actionPending,
      actionPendingStartTimes,
      actionPendingLifecycleModes,
      actionPendingLifecycleObserved,
      groupUpdateQueue,
      pollTimeout: options.pollTimeout ?? 30000,
      stopPendingActionsPolling,
      resolveOperation: noOperation,
    });
    return {
      actionPending,
      actionPendingStartTimes,
      groupUpdateQueue,
      stopPendingActionsPolling,
    };
  }

  it('settles presence-mode and unmoded pending actions as soon as the container is listed', () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const result = buildPrune({
      now: 1000,
      startTimes: { c1: 1000, web: 1000 },
      snapshots: { c1: web, web },
      modes: { c1: 'presence' },
      containers: [web],
    });

    expect(result.actionPendingStartTimes.value.size).toBe(0);
    expect(result.actionPending.value.size).toBe(0);
  });

  it('keeps an update-mode pending action until the grace window passes', () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const result = buildPrune({
      now: 1000,
      startTimes: { c1: 1000 },
      snapshots: { c1: web },
      modes: { c1: 'update' },
      containers: [web],
    });

    expect(result.actionPending.value.has('c1')).toBe(true);
    expect(result.stopPendingActionsPolling).not.toHaveBeenCalled();
  });

  it('finds the live container by its action key when no snapshot was recorded', () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const result = buildPrune({
      now: 1000,
      startTimes: { c1: 1000 },
      modes: { c1: 'presence' },
      containers: [web],
    });

    expect(result.actionPendingStartTimes.value.has('c1')).toBe(false);
  });

  it('does not index containers that have neither an id nor a name', () => {
    const blank = makeContainer({ id: '', name: '', identityKey: '' });
    const result = buildPrune({
      now: 1000,
      startTimes: { '': 1000 },
      modes: { '': 'presence' },
      containers: [blank],
    });

    expect(result.actionPendingStartTimes.value.has('')).toBe(true);
  });

  it('times a pending action out exactly at the poll timeout', () => {
    const before = buildPrune({ now: 29999, startTimes: { gone: 0 } });
    expect(before.actionPendingStartTimes.value.has('gone')).toBe(true);

    const at = buildPrune({ now: 30000, startTimes: { gone: 0 } });
    expect(at.actionPendingStartTimes.value.has('gone')).toBe(false);
  });

  it('stops polling only when no pending action is left', () => {
    const gone = makeContainer({ id: 'gone', name: 'gone' });
    const empty = buildPrune({ now: 30000, startTimes: { gone: 0 }, snapshots: { gone } });
    expect(empty.stopPendingActionsPolling).toHaveBeenCalledTimes(1);

    const remaining = buildPrune({ now: 100, startTimes: { gone: 0 }, snapshots: { gone } });
    expect(remaining.stopPendingActionsPolling).not.toHaveBeenCalled();
  });

  it('drops a settled container from the client-side group queue', () => {
    const web = makeContainer({ id: 'c1', name: 'web' });
    const result = buildPrune({
      now: 1000,
      startTimes: { c1: 1000 },
      snapshots: { c1: web },
      modes: { c1: 'presence' },
      containers: [web],
      queue: ['c1', 'c2'],
    });

    expect([...result.groupUpdateQueue.value]).toEqual(['c2']);
  });
});

describe('useContainerActions mutants: pollPendingActionsState', () => {
  it('marks the poll in flight while pruning and clears it afterwards', async () => {
    const inFlight = ref(false);
    const seen: boolean[] = [];
    const prune = vi.fn(() => {
      seen.push(inFlight.value);
    });

    await pollPendingActionsState({
      pendingActionsPollInFlight: inFlight,
      loadContainers: vi.fn(),
      prunePendingActions: prune,
    });

    expect(seen).toEqual([true]);
    expect(inFlight.value).toBe(false);
    expect(prune).toHaveBeenCalledWith(expect.any(Number));
  });

  it('skips a poll that is already in flight', async () => {
    const inFlight = ref(true);
    const prune = vi.fn();

    await pollPendingActionsState({
      pendingActionsPollInFlight: inFlight,
      loadContainers: vi.fn(),
      prunePendingActions: prune,
    });

    expect(prune).not.toHaveBeenCalled();
    expect(inFlight.value).toBe(true);
  });

  it('clears the in-flight flag even when pruning throws', async () => {
    const inFlight = ref(false);

    await expect(
      pollPendingActionsState({
        pendingActionsPollInFlight: inFlight,
        loadContainers: vi.fn(),
        prunePendingActions: () => {
          throw new Error('prune failed');
        },
      }),
    ).rejects.toThrow('prune failed');

    expect(inFlight.value).toBe(false);
  });
});

describe('useContainerActions mutants: executeAction', () => {
  const web = makeContainer({ id: 'container-1', name: 'web' });

  it('returns false and surfaces the disabled reason when container actions are disabled', async () => {
    mocks.containerActionsEnabled.value = false;
    const { composable, error } = await mountActionsHarness({ containers: [web] });
    const action = vi.fn();

    const result = await composable.executeAction('web', action, { containerId: 'container-1' });

    expect(result).toBe(false);
    expect(action).not.toHaveBeenCalled();
    expect(error.value).toBe(DISABLED_REASON);
  });

  it('returns false without calling the action when the container id cannot be resolved', async () => {
    const { composable } = await mountActionsHarness({ containers: [web] });
    const action = vi.fn();

    expect(await composable.executeAction('ghost', action)).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it('refuses a second action for the same container while one is in flight', async () => {
    const { composable } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    const gate = deferred();
    const action = vi.fn(() => gate.promise);

    const first = composable.executeAction('web', action, { kind: 'lifecycle' });
    await flushPromises();
    expect(composable.actionInProgress.value.get('container-1')).toBe('lifecycle');

    expect(await composable.executeAction('web', action, { kind: 'lifecycle' })).toBe(false);
    expect(action).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    expect(await first).toBe(true);
    expect(composable.actionInProgress.value.size).toBe(0);
  });

  it('returns true on success and only toasts when a success message was given', async () => {
    const { composable } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });

    expect(await composable.executeAction('web', vi.fn().mockResolvedValue({}))).toBe(true);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();

    expect(
      await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
        successMessage: 'Done with web',
      }),
    ).toBe(true);
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Done with web');
  });

  it('snapshots the container matched by id even when the target name does not match', async () => {
    const other = makeContainer({ id: 'container-0', name: 'other' });
    const { composable } = await mountActionsHarness({ containers: [other, web] });

    await composable.executeAction('old-name', vi.fn().mockResolvedValue({}), {
      containerId: 'container-1',
      pendingLifecycleMode: 'update',
    });

    expect(composable.actionPending.value.get('old-name')).toEqual(
      expect.objectContaining({ id: 'container-1', name: 'web' }),
    );
  });

  it('falls back to the container with the target name when the id is not listed', async () => {
    const other = makeContainer({ id: 'container-0', name: 'other' });
    const { composable } = await mountActionsHarness({
      containers: [other, web],
      containerIdMap: { web: 'gone-id' },
    });

    await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
      pendingLifecycleMode: 'update',
    });

    expect(composable.actionPending.value.get('web')).toEqual(
      expect.objectContaining({ id: 'container-1', name: 'web' }),
    );
  });

  it('does not track a pending update when no container snapshot exists', async () => {
    vi.useFakeTimers();
    const { composable } = await mountActionsHarness({ containerIdMap: { web: 'container-1' } });

    await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
      pendingLifecycleMode: 'update',
    });

    expect(composable.actionPending.value.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not track a pending action for a lifecycle action whose container is still listed', async () => {
    const { composable } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });

    await composable.executeAction('web', vi.fn().mockResolvedValue({}), { kind: 'lifecycle' });

    expect(composable.actionPending.value.size).toBe(0);
  });

  it('tracks a presence pending action when the container vanished after the reload', async () => {
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });

    await composable.executeAction('web', vi.fn().mockResolvedValue({}), { kind: 'lifecycle' });

    expect(composable.actionPending.value.get('web')).toEqual(
      expect.objectContaining({ id: 'container-1' }),
    );
  });

  it('does not track a pending action when the container was never listed', async () => {
    const { composable } = await mountActionsHarness({ containerIdMap: { web: 'container-1' } });

    await composable.executeAction('web', vi.fn().mockResolvedValue({}), { kind: 'lifecycle' });

    expect(composable.actionPending.value.size).toBe(0);
  });

  it('reloads containers after success, stale and failure unless reloadContainers is false', async () => {
    const { composable, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    const stale = new Error('No update available for this container');

    await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
      reloadContainers: false,
    });
    await composable.executeAction('web', vi.fn().mockRejectedValue(stale), {
      reloadContainers: false,
      treatNoUpdateAsStale: true,
    });
    await composable.executeAction('web', vi.fn().mockRejectedValue(new Error('boom')), {
      reloadContainers: false,
    });
    expect(loadContainers).not.toHaveBeenCalled();

    await composable.executeAction('web', vi.fn().mockResolvedValue({}));
    expect(loadContainers).toHaveBeenCalledTimes(1);
    await composable.executeAction('web', vi.fn().mockRejectedValue(stale), {
      treatNoUpdateAsStale: true,
    });
    expect(loadContainers).toHaveBeenCalledTimes(2);
    await composable.executeAction('web', vi.fn().mockRejectedValue(new Error('boom')));
    expect(loadContainers).toHaveBeenCalledTimes(3);
  });

  describe('action tab refresh', () => {
    const detailRefreshCalls = () =>
      mocks.getBackups.mock.calls.length +
      mocks.getContainerUpdateOperations.mock.calls.length +
      mocks.getContainerTriggersWithReasons.mock.calls.length;

    it('refreshes the action tab only for the selected container while the actions tab is open', async () => {
      vi.useFakeTimers();
      const other = makeContainer({ id: 'container-2', name: 'other' });
      const { composable, activeDetailTab } = await mountActionsHarness({
        containers: [web, other],
        containerIdMap: { web: 'container-1', other: 'container-2' },
        selectedContainer: web,
        activeDetailTab: 'overview',
      });
      mocks.getBackups.mockClear();
      mocks.getContainerUpdateOperations.mockClear();
      mocks.getContainerTriggersWithReasons.mockClear();

      // Selected container, but the actions tab is not open.
      await composable.executeAction('web', vi.fn().mockResolvedValue({}));
      expect(detailRefreshCalls()).toBe(0);

      // Actions tab open, but the action ran on a different container.
      activeDetailTab.value = 'actions';
      await nextTick();
      mocks.getBackups.mockClear();
      mocks.getContainerUpdateOperations.mockClear();
      mocks.getContainerTriggersWithReasons.mockClear();
      await composable.executeAction('other', vi.fn().mockResolvedValue({}));
      expect(detailRefreshCalls()).toBe(0);

      // Both: the selected container on the actions tab.
      await composable.executeAction('web', vi.fn().mockResolvedValue({}));
      expect(mocks.getBackups).toHaveBeenCalledTimes(1);
      expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);
      expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledTimes(1);
    });
  });
});

describe('useContainerActions mutants: action tab watcher', () => {
  const detailRefreshCalls = () =>
    mocks.getBackups.mock.calls.length +
    mocks.getContainerUpdateOperations.mock.calls.length +
    mocks.getContainerTriggersWithReasons.mock.calls.length;

  it('does not schedule a detail refresh when nothing is selected', async () => {
    vi.useFakeTimers();
    await mountActionsHarness({ activeDetailTab: 'actions' });

    await vi.advanceTimersByTimeAsync(1000);

    expect(detailRefreshCalls()).toBe(0);
  });

  it('does not schedule a detail refresh for a selected container on another tab', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      activeDetailTab: 'overview',
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(detailRefreshCalls()).toBe(0);
  });

  it('schedules one debounced detail refresh for a selected container on the actions tab', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      activeDetailTab: 'actions',
    });
    expect(detailRefreshCalls()).toBe(0);

    await vi.advanceTimersByTimeAsync(1000);

    expect(mocks.getBackups).toHaveBeenCalledTimes(1);
  });

  it('cancels the scheduled refresh when the user leaves the actions tab', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { activeDetailTab } = await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      activeDetailTab: 'actions',
    });
    activeDetailTab.value = 'overview';
    await nextTick();

    await vi.advanceTimersByTimeAsync(1000);

    expect(detailRefreshCalls()).toBe(0);
  });

  it('cancels the scheduled refresh when the selection is cleared', async () => {
    vi.useFakeTimers();
    const web = makeContainer({ id: 'container-1', name: 'web' });
    const { selectedContainer } = await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      activeDetailTab: 'actions',
    });
    selectedContainer.value = null;
    await nextTick();

    await vi.advanceTimersByTimeAsync(1000);

    expect(detailRefreshCalls()).toBe(0);
  });
});

describe('useContainerActions mutants: polling lifecycle', () => {
  const web = makeContainer({ id: 'container-1', name: 'web' });

  it('stops polling and drops its timer once the pending container settles', async () => {
    vi.useFakeTimers();
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });
    await composable.startContainer('web');
    expect(composable.actionPending.value.has('web')).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    containers.value = [web];
    await nextTick();

    expect(composable.actionPending.value.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a single poll timer when a second pending action starts polling', async () => {
    vi.useFakeTimers();
    const db = makeContainer({ id: 'container-2', name: 'db' });
    const { composable, containers, loadContainers } = await mountActionsHarness({
      containers: [web, db],
      containerIdMap: { web: 'container-1', db: 'container-2' },
    });
    const removals = ['container-1', 'container-2'];
    loadContainers.mockImplementation(async () => {
      const removed = removals.shift();
      containers.value = containers.value.filter((container) => container.id !== removed);
    });

    await composable.startContainer('web');
    await composable.startContainer('db');

    expect(composable.actionPending.value.size).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('clears the polling timer when the host unmounts', async () => {
    vi.useFakeTimers();
    const { composable, containers, loadContainers, wrapper } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    loadContainers.mockImplementation(async () => {
      containers.value = [];
    });
    await composable.startContainer('web');
    expect(vi.getTimerCount()).toBe(1);

    wrapper.unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('schedules no further poll when the pending map is empty by the time the timer fires', async () => {
    vi.useFakeTimers();
    seedActiveOperation(web, 'in-progress');
    const { composable } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
      kind: 'update',
      pendingLifecycleMode: 'update',
    });
    expect(vi.getTimerCount()).toBe(1);
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    composable.actionPending.value.clear();
    await vi.advanceTimersByTimeAsync(PENDING_ACTIONS_POLL_INTERVAL_MS);

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs the poll interval off by 2x per tick and caps it at the max interval', async () => {
    vi.useFakeTimers();
    seedActiveOperation(web, 'in-progress');
    const { composable } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
      kind: 'update',
      pendingLifecycleMode: 'update',
    });

    // Polls fire at 2s, 6s and 14s, all inside the 30s pending timeout.
    await vi.advanceTimersByTimeAsync(14000);

    expect(composable.actionPending.value.has('web')).toBe(true);
    const pollDelays = setTimeoutSpy.mock.calls
      .map((call) => call[1])
      .filter((delay) => typeof delay === 'number' && delay >= PENDING_ACTIONS_POLL_INTERVAL_MS);
    expect(pollDelays).toEqual([2000, 4000, 8000, 8000]);
  });

  it('clears the debounced detail refresh timer when the host unmounts', async () => {
    vi.useFakeTimers();
    const { wrapper } = await mountActionsHarness({
      containers: [web],
      selectedContainer: web,
      activeDetailTab: 'actions',
    });
    expect(vi.getTimerCount()).toBe(1);

    wrapper.unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('times a pending update out 30s after it first started, not after it was last re-marked', async () => {
    vi.useFakeTimers();
    seedActiveOperation(web, 'in-progress');
    const { composable } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    const update = () =>
      composable.executeAction('web', vi.fn().mockResolvedValue({}), {
        kind: 'update',
        pendingLifecycleMode: 'update',
      });
    await update();
    expect(composable.actionPending.value.has('web')).toBe(true);

    await vi.advanceTimersByTimeAsync(20000);
    await update();
    expect(composable.actionPending.value.has('web')).toBe(true);

    await vi.advanceTimersByTimeAsync(11000);

    expect(composable.actionPending.value.has('web')).toBe(false);
  });

  it('keeps a pending update while its live operation is still active', async () => {
    vi.useFakeTimers();
    seedActiveOperation(web, 'in-progress');
    const { composable, containers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
      kind: 'update',
      pendingLifecycleMode: 'update',
    });

    await vi.advanceTimersByTimeAsync(PENDING_ACTIONS_POLL_INTERVAL_MS * 4);
    containers.value = [web];
    await nextTick();

    expect(composable.actionPending.value.has('web')).toBe(true);
  });

  it('settles a pending update from the real store state, ignoring the display hold', async () => {
    vi.useFakeTimers();
    const { composable, containers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    await composable.executeAction('web', vi.fn().mockResolvedValue({}), {
      kind: 'update',
      pendingLifecycleMode: 'update',
    });

    // The status change is the lifecycle signal that arms settling.
    containers.value = [{ ...web, status: 'stopped' }];
    await nextTick();
    expect(composable.actionPending.value.has('web')).toBe(true);

    useOperationDisplayHold().holdOperationDisplay({
      operationId: 'op-held',
      operation: { id: 'op-held', status: 'in-progress', phase: 'pulling', updatedAt: '' },
      containerId: 'container-1',
      containerName: 'web',
      now: Date.now(),
    });
    containers.value = [web];
    await nextTick();

    expect(composable.actionPending.value.has('web')).toBe(false);
  });

  it('re-arms the lifecycle signal when a new update is marked for the same container', async () => {
    vi.useFakeTimers();
    seedActiveOperation(web, 'in-progress');
    const { composable, containers } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    const update = () =>
      composable.executeAction('web', vi.fn().mockResolvedValue({}), {
        kind: 'update',
        pendingLifecycleMode: 'update',
      });
    await update();

    // The poll at 2s sees the in-progress operation and records the lifecycle signal.
    await vi.advanceTimersByTimeAsync(PENDING_ACTIONS_POLL_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(1000);
    useOperationStore().applyOperationChanged({
      operationId: 'op-container-1',
      containerId: 'container-1',
      containerName: 'web',
      status: 'succeeded',
    });
    await update();

    // A fresh update must wait for its own signal or the grace window.
    await vi.advanceTimersByTimeAsync(1000);
    containers.value = [web];
    await nextTick();

    expect(composable.actionPending.value.has('web')).toBe(true);
  });
});
