import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { setI18nLocale } from '@/boot/i18n';
import { resetDependencyGraphState } from '@/composables/useDependencyGraph';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import { _resetScanLifecycleStateForTests } from '@/composables/useScanLifecycle';
import { useUpdateBatches } from '@/composables/useUpdateBatches';
import type { BulkUpdatePlan } from '@/utils/bulk-update-plan';
import { ApiError } from '@/utils/error';
import {
  DISABLED_REASON,
  installMockDefaults,
  lastDialog,
  makeContainer,
  mocks,
  mountActionsHarness,
  seedActiveOperation,
  tt,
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

const STALE_MESSAGE = 'No update available for this container';

function acceptOnly(accepted: string[], rejected: Array<{ id: string; message: string }> = []) {
  return async () => ({
    message: 'Container update requests processed',
    accepted: accepted.map((containerId) => ({
      containerId,
      containerName: containerId,
      operationId: `op-${containerId}`,
    })),
    rejected: rejected.map((entry) => ({
      containerId: entry.id,
      containerName: entry.id,
      message: entry.message,
    })),
  });
}

function makePlan(overrides: Partial<BulkUpdatePlan> = {}): BulkUpdatePlan {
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

describe('useContainerActions mutants: group update dialog', () => {
  it('builds the confirm dialog from the dispatch list with the count in header and accept label', async () => {
    const a = makeContainer({ id: 'a', name: 'alpha', newTag: '2.0.0' });
    const b = makeContainer({ id: 'b', name: 'beta', newTag: '2.0.0' });
    const { composable } = await mountActionsHarness({ containers: [a, b] });

    composable.updateAllInGroup({ key: 'stack', containers: [a, b] });

    expect(lastDialog()).toMatchObject({
      header: tt('containerComponents.confirmDialogs.bulkUpdate.header', { count: 2 }),
      message: `${tt('containerComponents.confirmDialogs.bulkUpdate.dispatchHeading')}\n• alpha\n• beta`,
      acceptLabel: tt('containerComponents.confirmDialogs.bulkUpdate.accept', { count: 2 }),
      rejectLabel: tt('containerComponents.confirmDialogs.cancel'),
      severity: 'warn',
    });
    expect(lastDialog().header).toBe('Update 2 containers');
  });

  it('dispatches nothing when every target is gone by the time the dialog is accepted', async () => {
    const a = makeContainer({ id: 'a', name: 'alpha', newTag: '2.0.0' });
    const { composable, containers } = await mountActionsHarness({ containers: [a] });
    composable.updateAllInGroup({ key: 'stack', containers: [a] });
    const dialogCount = mocks.confirmRequire.mock.calls.length;
    containers.value = [];

    await lastDialog().accept();

    expect(mocks.updateContainers).not.toHaveBeenCalled();
    expect(mocks.confirmRequire).toHaveBeenCalledTimes(dialogCount);
  });
});

describe('useContainerActions mutants: group update outcomes', () => {
  const a = makeContainer({ id: 'a', name: 'alpha', newTag: '2.0.0' });
  const b = makeContainer({ id: 'b', name: 'beta', newTag: '2.0.0' });
  const c = makeContainer({ id: 'c', name: 'gamma', newTag: '2.0.0' });

  async function runGroup(containers = [a, b, c]) {
    const harness = await mountActionsHarness({ containers });
    harness.composable.updateAllInGroup({ key: 'stack', containers });
    await lastDialog().accept();
    return harness;
  }

  it('freezes a batch and queues everything behind the head when several containers are accepted', async () => {
    const { composable } = await runGroup();

    expect(useUpdateBatches().getBatch('stack')).toBeDefined();
    expect(composable.isContainerUpdateQueued(a)).toBe(false);
    expect(composable.isContainerUpdateQueued(b)).toBe(true);
    expect(composable.isContainerUpdateQueued(c)).toBe(true);
    expect([...composable.actionPending.value.keys()].sort()).toEqual(['a', 'b', 'c']);
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      tt('containersView.toast.queuedUpdateGroupMultiple', { count: 3, group: 'stack' }),
    );
  });

  it('neither batches nor queues a lone accepted container, and leaves rejected ones untracked', async () => {
    useUpdateBatches().captureBatch('stack', 9);
    mocks.updateContainers.mockImplementation(
      acceptOnly(['b'], [{ id: 'a', message: 'Registry unreachable' }]),
    );

    const { composable } = await runGroup([a, b]);

    expect(useUpdateBatches().getBatch('stack')).toBeUndefined();
    expect(composable.isContainerUpdateQueued(b)).toBe(false);
    expect([...composable.actionPending.value.keys()]).toEqual(['b']);
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.groupUpdateRejected', {
        name: 'a',
        message: 'Registry unreachable',
      }),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      tt('containersView.toast.queuedUpdateGroupSingle', { count: 1, group: 'stack' }),
    );
  });

  it('clears any stale batch and stays quiet when every rejection is a stale no-update error', async () => {
    useUpdateBatches().captureBatch('stack', 9);
    mocks.updateContainers.mockImplementation(
      acceptOnly(
        [],
        [
          { id: 'a', message: STALE_MESSAGE },
          { id: 'b', message: STALE_MESSAGE },
        ],
      ),
    );

    const { composable } = await runGroup([a, b]);

    expect(useUpdateBatches().getBatch('stack')).toBeUndefined();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(composable.actionPending.value.size).toBe(0);
    expect(composable.actionInProgress.value.size).toBe(0);
  });

  it('reports the thrown message, or the group fallback when none is available, and drops the batch', async () => {
    useUpdateBatches().captureBatch('stack', 9);
    mocks.updateContainers.mockRejectedValueOnce(new Error('daemon down'));
    await runGroup([a, b]);
    expect(mocks.toastError).toHaveBeenLastCalledWith('daemon down');
    expect(useUpdateBatches().getBatch('stack')).toBeUndefined();

    mocks.updateContainers.mockRejectedValueOnce({});
    await runGroup([a, b]);
    expect(mocks.toastError).toHaveBeenLastCalledWith(
      tt('containerComponents.actionToasts.groupUpdateFailed', { name: 'stack' }),
    );
  });

  it('warns and sends nothing when a target is already queued', async () => {
    const { composable } = await mountActionsHarness({ containers: [a, b] });
    seedActiveOperation(b, 'queued', { batchId: 'x', queuePosition: 2, queueTotal: 3 });

    composable.updateAllInGroup({ key: 'stack', containers: [a, b] });

    expect(mocks.toastWarning).toHaveBeenCalledWith(
      tt('containersView.toast.updateAlreadyInProgress'),
    );
    expect(mocks.confirmRequire).not.toHaveBeenCalled();
  });
});

describe('useContainerActions mutants: selective bulk update', () => {
  const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });
  const api = makeContainer({ id: 'container-2', name: 'api', newTag: '2.0.0' });
  const bothPlan = () =>
    makePlan({
      dispatch: [
        { id: 'container-1', name: 'web' },
        { id: 'container-2', name: 'api' },
      ],
    });

  it('labels the cancel button with the localized cancel text', async () => {
    const { composable } = await mountActionsHarness({ containers: [web, api] });

    composable.confirmBulkUpdate(bothPlan());

    expect(lastDialog().rejectLabel).toBe(tt('containerComponents.confirmDialogs.cancel'));
    expect(lastDialog().rejectLabel).toBe('Cancel');
  });

  it('surfaces the disabled reason and sends nothing when actions get disabled before accepting', async () => {
    const { composable, error } = await mountActionsHarness({ containers: [web, api] });
    composable.confirmBulkUpdate(bothPlan());
    mocks.containerActionsEnabled.value = false;

    lastDialog().accept();
    await flushPromises();

    expect(error.value).toBe(DISABLED_REASON);
    expect(mocks.updateContainers).not.toHaveBeenCalled();
  });

  it('aborts the whole batch with a warning when a target is already queued', async () => {
    const { composable } = await mountActionsHarness({ containers: [web, api] });
    seedActiveOperation(api, 'queued', { batchId: 'x', queuePosition: 2, queueTotal: 3 });
    composable.confirmBulkUpdate(bothPlan());

    lastDialog().accept();
    await flushPromises();

    expect(mocks.toastWarning).toHaveBeenCalledWith(
      tt('containersView.toast.updateAlreadyInProgress'),
    );
    expect(mocks.updateContainers).not.toHaveBeenCalled();
  });

  it('sends nothing when no planned entry is still in the list', async () => {
    const { composable } = await mountActionsHarness({ containers: [web] });
    composable.confirmBulkUpdate(makePlan({ dispatch: [{ id: 'container-gone', name: 'ghost' }] }));

    lastDialog().accept();
    await flushPromises();

    expect(mocks.updateContainers).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(composable.actionInProgress.value.size).toBe(0);
  });

  it('only tracks accepted targets and queues nothing behind a lone accepted head', async () => {
    mocks.updateContainers.mockImplementation(
      acceptOnly(['container-2'], [{ id: 'container-1', message: 'Registry unreachable' }]),
    );
    const { composable } = await mountActionsHarness({ containers: [web, api] });
    composable.confirmBulkUpdate(bothPlan());

    lastDialog().accept();
    await flushPromises();

    expect([...composable.actionPending.value.keys()]).toEqual(['container-2']);
    expect(composable.isContainerUpdateQueued(api)).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.groupUpdateRejected', {
        name: 'container-1',
        message: 'Registry unreachable',
      }),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      tt('containerComponents.confirmDialogs.bulkUpdate.successMessage', { count: 1 }),
    );
  });

  it('reports a thrown message, or a target-count fallback, when the request fails', async () => {
    const { composable } = await mountActionsHarness({ containers: [web, api] });

    mocks.updateContainers.mockRejectedValueOnce(new Error('daemon down'));
    composable.confirmBulkUpdate(bothPlan());
    lastDialog().accept();
    await flushPromises();
    expect(mocks.toastError).toHaveBeenLastCalledWith('daemon down');

    mocks.updateContainers.mockRejectedValueOnce({});
    composable.confirmBulkUpdate(bothPlan());
    lastDialog().accept();
    await flushPromises();
    expect(mocks.toastError).toHaveBeenLastCalledWith(
      tt('containersView.toast.batchFailedNoGroup', { count: 2 }),
    );

    mocks.updateContainers.mockRejectedValueOnce({});
    composable.confirmBulkUpdate(makePlan({ dispatch: [{ id: 'container-1', name: 'web' }] }));
    lastDialog().accept();
    await flushPromises();
    expect(mocks.toastError).toHaveBeenLastCalledWith(
      tt('containerComponents.actionToasts.groupUpdateFailed', { name: 'web' }),
    );
    expect(composable.actionInProgress.value.size).toBe(0);
  });
});

describe('useContainerActions mutants: dependency group update', () => {
  const db = makeContainer({ id: 'db-1', name: 'db' });
  const target = { id: 'db-1', identityKey: db.identityKey, name: 'db' };

  async function mountDb() {
    return mountActionsHarness({ containers: [db], containerIdMap: { db: 'db-1' } });
  }

  const twoWaves = {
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
  };

  it('starts not loading, flags loading while the preview is fetched, then clears it', async () => {
    const { composable } = await mountDb();
    expect(composable.dependencyGroupPreviewLoading.value).toBe(false);
    let release!: (value: unknown) => void;
    mocks.previewUpdateChain.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const pending = composable.confirmDependencyGroupUpdate(target);
    await flushPromises();
    expect(composable.dependencyGroupPreviewLoading.value).toBe(true);

    release(twoWaves);
    await pending;
    expect(composable.dependencyGroupPreviewLoading.value).toBe(false);
  });

  it('lists the update waves on separate lines and builds the exact dialog', async () => {
    const { composable } = await mountDb();
    mocks.previewUpdateChain.mockResolvedValueOnce(twoWaves);

    await composable.confirmDependencyGroupUpdate(target);

    expect(lastDialog()).toMatchObject({
      header: tt('containerComponents.confirmDialogs.dependencyGroup.header'),
      message:
        tt('containerComponents.confirmDialogs.dependencyGroup.message', {
          name: 'db',
          count: 2,
        }) +
        tt('containerComponents.confirmDialogs.dependencyGroup.waveList', {
          list: '1. db\n2. web, api',
        }),
      rejectLabel: 'Cancel',
      acceptLabel: tt('containerComponents.confirmDialogs.dependencyGroup.acceptLabel'),
      severity: 'warn',
    });
  });

  it('names the container in the single-container message and adds nothing else for an empty chain', async () => {
    const { composable } = await mountDb();
    mocks.previewUpdateChain.mockResolvedValueOnce({
      waves: [],
      warnings: { cycles: [], unresolved: [] },
    });

    await composable.confirmDependencyGroupUpdate(target);

    expect(lastDialog().message).toBe(
      tt('containerComponents.confirmDialogs.dependencyGroup.messageSingle', { name: 'db' }),
    );
    expect(lastDialog().message).toContain('db');
  });

  it('adds cycle and unresolved warnings only when the preview reports them', async () => {
    const { composable } = await mountDb();
    const base = tt('containerComponents.confirmDialogs.dependencyGroup.messageSingle', {
      name: 'db',
    });
    const list = tt('containerComponents.confirmDialogs.dependencyGroup.waveList', {
      list: '1. db',
    });
    const oneWave = [{ index: 0, containers: [{ id: 'db-1', name: 'db', actionKind: 'update' }] }];

    mocks.previewUpdateChain.mockResolvedValueOnce({
      waves: oneWave,
      warnings: { cycles: [], unresolved: [] },
    });
    await composable.confirmDependencyGroupUpdate(target);
    expect(lastDialog().message).toBe(base + list);

    mocks.previewUpdateChain.mockResolvedValueOnce({
      waves: oneWave,
      warnings: {
        cycles: [
          ['a', 'b'],
          ['c', 'd'],
        ],
        unresolved: ['ghost'],
      },
    });
    await composable.confirmDependencyGroupUpdate(target);
    expect(lastDialog().message).toBe(
      base +
        list +
        tt('containerComponents.confirmDialogs.dependencyGroup.cycleWarning', {
          cycles: 'a → b; c → d',
        }) +
        tt('containerComponents.confirmDialogs.dependencyGroup.unresolvedWarning'),
    );
  });

  it('adds only the unresolved warning when there is no cycle', async () => {
    const { composable } = await mountDb();
    mocks.previewUpdateChain.mockResolvedValueOnce({
      waves: [],
      warnings: { cycles: [], unresolved: ['ghost'] },
    });

    await composable.confirmDependencyGroupUpdate(target);

    expect(lastDialog().message).toBe(
      tt('containerComponents.confirmDialogs.dependencyGroup.messageSingle', { name: 'db' }) +
        tt('containerComponents.confirmDialogs.dependencyGroup.unresolvedWarning'),
    );
  });

  describe('cross-host chains', () => {
    const crossHostEdge = {
      from: 'web-1',
      to: 'db-1',
      action: 'update',
      source: 'label',
      toAgent: 'agent-2',
      crossHost: true,
    };

    it('labels each container with its agent when the chain spans hosts', async () => {
      const { composable } = await mountDb();
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          {
            index: 0,
            containers: [{ id: 'db-1', name: 'db', actionKind: 'update', agent: 'agent-2' }],
          },
          { index: 1, containers: [{ id: 'web-1', name: 'web', actionKind: 'restart' }] },
        ],
        edges: [crossHostEdge],
        warnings: { cycles: [], unresolved: [], ambiguous: [] },
      });

      await composable.confirmDependencyGroupUpdate(target);

      expect(lastDialog().message).toBe(
        tt('containerComponents.confirmDialogs.dependencyGroup.message', {
          name: 'db',
          count: 1,
        }) +
          tt('containerComponents.confirmDialogs.dependencyGroup.waveList', {
            list: `1. db @ agent-2\n2. web @ ${tt('containerComponents.dependencyGraph.controllerHost')} (restart)`,
          }),
      );
    });

    it('labels the hosts when only some edges cross hosts', async () => {
      const { composable } = await mountDb();
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          {
            index: 0,
            containers: [{ id: 'db-1', name: 'db', actionKind: 'update', agent: 'agent-2' }],
          },
          { index: 1, containers: [{ id: 'web-1', name: 'web', actionKind: 'update' }] },
        ],
        edges: [
          { ...crossHostEdge, crossHost: false },
          { ...crossHostEdge, crossHost: true },
        ],
        warnings: { cycles: [], unresolved: [], ambiguous: [] },
      });

      await composable.confirmDependencyGroupUpdate(target);

      expect(lastDialog().message).toContain(`1. db @ agent-2`);
      expect(lastDialog().message).toContain(
        `2. web @ ${tt('containerComponents.dependencyGraph.controllerHost')}`,
      );
    });

    it('leaves names unlabelled when no edge crosses hosts', async () => {
      const { composable } = await mountDb();
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [
          {
            index: 0,
            containers: [{ id: 'db-1', name: 'db', actionKind: 'update', agent: 'agent-2' }],
          },
        ],
        edges: [{ ...crossHostEdge, crossHost: false }],
        warnings: { cycles: [], unresolved: [], ambiguous: [] },
      });

      await composable.confirmDependencyGroupUpdate(target);

      expect(lastDialog().message).toContain('1. db');
      expect(lastDialog().message).not.toContain('@');
    });

    it('warns about ambiguous references and tells the user to rename the containers', async () => {
      const { composable } = await mountDb();
      mocks.previewUpdateChain.mockResolvedValueOnce({
        waves: [],
        warnings: {
          cycles: [],
          unresolved: [],
          ambiguous: [
            { nodeId: 'web-1', target: 'agent-2:db', candidateIds: ['db-1', 'db-2'] },
            { nodeId: 'web-1', target: 'agent-2:cache', candidateIds: ['c-1', 'c-2'] },
          ],
        },
      });

      await composable.confirmDependencyGroupUpdate(target);

      expect(lastDialog().message).toBe(
        tt('containerComponents.confirmDialogs.dependencyGroup.messageSingle', { name: 'db' }) +
          tt('containerComponents.confirmDialogs.dependencyGroup.ambiguousWarning', {
            targets: 'agent-2:db, agent-2:cache',
          }),
      );
    });
  });

  it('shows the preview failure with the container name when the error carries no message', async () => {
    const { composable, error } = await mountDb();
    mocks.previewUpdateChain.mockRejectedValueOnce({});

    await composable.confirmDependencyGroupUpdate(target);

    const detail = tt('containerComponents.confirmDialogs.dependencyGroup.previewFailedDetail', {
      name: 'db',
    });
    expect(error.value).toBe(detail);
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.confirmDialogs.dependencyGroup.previewFailedTitle'),
      detail,
    );
    expect(composable.dependencyGroupPreviewLoading.value).toBe(false);
  });

  describe('after the chain dialog is accepted', () => {
    async function acceptChain() {
      const harness = await mountDb();
      mocks.previewUpdateChain.mockResolvedValueOnce(twoWaves);
      await harness.composable.confirmDependencyGroupUpdate(target);
      return harness;
    }

    it('sends the previewed ids, reloads, and toasts success', async () => {
      mocks.updateDependencyGroup.mockResolvedValueOnce({
        accepted: [{ containerId: 'db-1' }],
        rejected: [],
      });
      const { loadContainers } = await acceptChain();

      await lastDialog().accept();

      expect(mocks.updateDependencyGroup).toHaveBeenCalledWith('db-1', ['db-1', 'web-1', 'api-1']);
      expect(loadContainers).toHaveBeenCalledTimes(1);
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        tt('containerComponents.confirmDialogs.dependencyGroup.successMessage', { name: 'db' }),
      );
    });

    it('shows a generic failure for non-conflict errors, with the thrown message when there is one', async () => {
      await acceptChain();
      const failedTitle = tt('containerComponents.confirmDialogs.dependencyGroup.failedTitle');

      mocks.updateDependencyGroup.mockRejectedValueOnce(new Error('daemon down'));
      await lastDialog().accept();
      expect(mocks.toastError).toHaveBeenLastCalledWith(failedTitle, 'daemon down');

      mocks.updateDependencyGroup.mockRejectedValueOnce(new ApiError('server error', 500));
      await lastDialog().accept();
      expect(mocks.toastError).toHaveBeenLastCalledWith(failedTitle, 'server error');

      mocks.updateDependencyGroup.mockRejectedValueOnce({});
      await lastDialog().accept();
      expect(mocks.toastError).toHaveBeenLastCalledWith(
        failedTitle,
        tt('containerComponents.confirmDialogs.dependencyGroup.failedDetail', { name: 'db' }),
      );
    });

    it('explains a stale chain on a 409 and does not reload', async () => {
      const { loadContainers } = await acceptChain();
      mocks.updateDependencyGroup.mockRejectedValueOnce(new ApiError('conflict', 409));

      await lastDialog().accept();

      expect(mocks.toastError).toHaveBeenCalledWith(
        tt('containerComponents.confirmDialogs.dependencyGroup.staleChainTitle'),
        tt('containerComponents.confirmDialogs.dependencyGroup.staleChainDetail', { name: 'db' }),
      );
      expect(loadContainers).not.toHaveBeenCalled();
    });
  });
});
