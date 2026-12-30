import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { setI18nLocale } from '@/boot/i18n';
import { resetDependencyGraphState, useDependencyGraph } from '@/composables/useDependencyGraph';
import { useOperationDisplayHold } from '@/composables/useOperationDisplayHold';
import { _resetScanLifecycleStateForTests, useScanLifecycle } from '@/composables/useScanLifecycle';
import { useUpdateBatches } from '@/composables/useUpdateBatches';
import { ELIGIBILITY_DOCS } from '@/composables/useUpdateStatus';
import {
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

const CANCEL = 'Cancel';
const STALE_MESSAGE = 'No update available for this container';

function softBlocker(reason: 'snoozed' | 'skip-tag', message: string) {
  return { reason, severity: 'soft' as const, message, actionable: true };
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

describe('useContainerActions mutants: confirmation dialogs', () => {
  const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });

  async function mountWeb(extra: Parameters<typeof mountActionsHarness>[0] = {}) {
    return mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
      selectedContainer: web,
      ...extra,
    });
  }

  it.each(['confirmUpdate', 'confirmForceUpdate'] as const)(
    'passes the selected GPU container to %s',
    async (action) => {
      const gpu = makeContainer({ ...web, details: { ...web.details, gpuVendors: ['NVIDIA'] } });
      const { composable } = await mountWeb({ containers: [gpu], selectedContainer: gpu });
      composable[action]('web');
      expect(lastDialog()).toMatchObject({ gpuContainerId: web.id });
    },
  );

  it('asks for confirmation before force updating, with the real labels', async () => {
    const { composable } = await mountWeb();

    composable.confirmForceUpdate('web');

    expect(lastDialog()).toMatchObject({
      header: tt('containerComponents.confirmDialogs.forceUpdate.header'),
      message: tt('containerComponents.confirmDialogs.forceUpdate.message', { name: 'web' }),
      rejectLabel: CANCEL,
      acceptLabel: tt('containerComponents.confirmDialogs.forceUpdate.acceptLabel'),
      severity: 'warn',
    });
    expect(lastDialog().message).toContain('web');
    expect(mocks.updateContainer).not.toHaveBeenCalled();
  });

  it('asks for confirmation before deleting and names the container', async () => {
    const { composable } = await mountWeb();

    composable.confirmDelete('web');

    expect(lastDialog()).toMatchObject({
      header: tt('containerComponents.confirmDialogs.delete.header'),
      message: tt('containerComponents.confirmDialogs.delete.message', { name: 'web' }),
      rejectLabel: CANCEL,
      acceptLabel: tt('containerComponents.confirmDialogs.delete.acceptLabel'),
      severity: 'danger',
    });
    expect(lastDialog().message).toContain('web');
    expect(mocks.deleteContainer).not.toHaveBeenCalled();
  });

  it('asks for confirmation before clearing the policy', async () => {
    const { composable } = await mountWeb();

    composable.confirmClearPolicy();

    expect(lastDialog()).toMatchObject({
      header: tt('containerComponents.confirmDialogs.clearPolicy.header'),
      message: tt('containerComponents.confirmDialogs.clearPolicy.message', { name: 'web' }),
      rejectLabel: CANCEL,
      acceptLabel: tt('containerComponents.confirmDialogs.clearPolicy.acceptLabel'),
      severity: 'warn',
    });
  });

  it('asks for confirmation before rolling back, worded for the selected or the latest backup', async () => {
    const { composable } = await mountWeb();

    composable.confirmRollback('backup-1');
    expect(lastDialog()).toMatchObject({
      header: tt('containerComponents.confirmDialogs.rollback.header'),
      message: tt('containerComponents.confirmDialogs.rollback.messageSelected', { name: 'web' }),
      rejectLabel: CANCEL,
      acceptLabel: tt('containerComponents.confirmDialogs.rollback.acceptLabel'),
      severity: 'danger',
    });
    expect(lastDialog().message).toContain('web');

    composable.confirmRollback();
    expect(lastDialog().message).toBe(
      tt('containerComponents.confirmDialogs.rollback.messageLatest', { name: 'web' }),
    );
    expect(lastDialog().message).toContain('web');
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it('labels the cancel button on stop, restart and update confirmations', async () => {
    const { composable } = await mountWeb();

    composable.confirmStop('web');
    expect(lastDialog().rejectLabel).toBe(CANCEL);
    composable.confirmRestart('web');
    expect(lastDialog().rejectLabel).toBe(CANCEL);
    composable.confirmUpdate('web');
    expect(lastDialog().rejectLabel).toBe(CANCEL);
  });

  describe('update confirmation wording', () => {
    it('describes a tag change with the update kind', async () => {
      const minor = makeContainer({
        id: 'container-1',
        name: 'web',
        currentTag: '1.0.0',
        newTag: '1.1.0',
        updateKind: 'minor',
      });
      const { composable } = await mountWeb({ selectedContainer: minor, containers: [minor] });

      composable.confirmUpdate('web');

      expect(lastDialog().message).toBe(
        tt('containerComponents.confirmDialogs.update.messageTagChange', {
          name: 'web',
          currentTag: '1.0.0',
          newTag: '1.1.0',
          kind: ' (minor)',
        }),
      );
      expect(lastDialog().message).toBe(
        'Update web? This will change the image tag from :1.0.0 to :1.1.0 (minor).',
      );
    });

    it('describes a tag change without a kind suffix when the kind is unknown', async () => {
      const unknown = makeContainer({
        id: 'container-1',
        name: 'web',
        currentTag: '1.0.0',
        newTag: '1.1.0',
        updateKind: null,
      });
      const { composable } = await mountWeb({ selectedContainer: unknown, containers: [unknown] });

      composable.confirmUpdate('web');

      expect(lastDialog().message).toBe(
        'Update web? This will change the image tag from :1.0.0 to :1.1.0.',
      );
    });

    it('describes a digest change by the current tag only', async () => {
      const digest = makeContainer({
        id: 'container-1',
        name: 'web',
        currentTag: 'latest',
        newTag: 'latest',
        updateKind: 'digest',
      });
      const { composable } = await mountWeb({ selectedContainer: digest, containers: [digest] });

      composable.confirmUpdate('web');

      expect(lastDialog().message).toBe(
        tt('containerComponents.confirmDialogs.update.messageDigestChange', {
          name: 'web',
          currentTag: 'latest',
        }),
      );
    });

    it('lists every soft blocker on its own line and offers the override', async () => {
      const blocked = makeContainer({
        id: 'container-1',
        name: 'web',
        currentTag: '1.0.0',
        newTag: '1.1.0',
        updateKind: 'minor',
        updateEligibility: {
          eligible: true,
          evaluatedAt: '2026-05-04T17:00:00.000Z',
          blockers: [
            softBlocker('snoozed', 'Snoozed until Friday'),
            softBlocker('skip-tag', 'Tag 1.1.0 is skipped'),
          ],
        },
      });
      const { composable } = await mountWeb({ selectedContainer: blocked, containers: [blocked] });

      composable.confirmUpdate('web');

      expect(lastDialog().message).toContain(
        tt('containerComponents.confirmDialogs.update.softBlockerSuffix', {
          list: '• Snoozed until Friday\n• Tag 1.1.0 is skipped',
        }),
      );
      expect(lastDialog().acceptLabel).toBe(
        tt('containerComponents.confirmDialogs.update.acceptLabelOverride'),
      );
      expect(lastDialog().link).toEqual({
        href: ELIGIBILITY_DOCS,
        label: tt('containerComponents.confirmDialogs.update.softBlockerLearnMore'),
      });
    });
  });

  describe('dependency notes', () => {
    function seedParents(parentNames: string[]) {
      useDependencyGraph().graph.value = {
        nodes: [
          { id: 'container-1', name: 'web', displayName: 'web' },
          ...parentNames.map((name) => ({ id: `p-${name}`, name, displayName: name })),
        ],
        edges: parentNames.map((name) => ({
          from: 'container-1',
          to: `p-${name}`,
          action: 'update' as const,
          source: 'label' as const,
        })),
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
    }

    async function mountWithParents(parentNames: string[]) {
      seedParents(parentNames);
      const parents = parentNames.map((name) =>
        makeContainer({ id: `p-${name}`, name, newTag: '2.0.0' }),
      );
      return mountActionsHarness({
        containers: [web, ...parents],
        containerIdMap: { web: 'container-1' },
        selectedContainer: web,
      });
    }

    it('adds the stale-parent warning without an overflow note when the parents fit', async () => {
      const { composable } = await mountWithParents(['db']);

      composable.confirmForceUpdate('web');

      expect(lastDialog().message).toBe(
        tt('containerComponents.confirmDialogs.forceUpdate.message', { name: 'web' }) +
          `\n\n${tt('containerComponents.dependencyGraph.staleParentsWarning', {
            name: 'web',
            parents: 'db',
            count: 1,
          })}`,
      );
      expect(lastDialog().acceptLabel).toBe(
        tt('containerComponents.dependencyGraph.staleParentsAccept'),
      );
    });

    it('counts the parents beyond the first five in the overflow note', async () => {
      const { composable } = await mountWithParents(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);

      composable.confirmForceUpdate('web');

      expect(lastDialog().message).toContain(
        ` ${tt('containerComponents.dependencyGraph.staleParentsOverflow', { count: 1 })}`,
      );
    });

    it('lists dependents on the single update confirmation without an overflow note when they fit', async () => {
      const db = makeContainer({ id: 'container-1', name: 'db', newTag: '2.0.0' });
      useDependencyGraph().graph.value = {
        nodes: [
          { id: 'container-1', name: 'db', displayName: 'db' },
          { id: 'w', name: 'web', displayName: 'web' },
          { id: 'a', name: 'api', displayName: 'api' },
        ],
        edges: [
          { from: 'w', to: 'container-1', action: 'update', source: 'label' },
          { from: 'a', to: 'container-1', action: 'update', source: 'label' },
        ],
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
      const { composable } = await mountActionsHarness({
        containers: [db],
        containerIdMap: { db: 'container-1' },
        selectedContainer: db,
      });

      composable.confirmUpdate('db');

      const message = lastDialog().message as string;
      expect(
        message.endsWith(
          `\n\n${tt('containerComponents.dependencyGraph.dependentsNote', {
            name: 'db',
            dependents: 'web, api',
            count: 2,
          })}`,
        ),
      ).toBe(true);
      expect(message).not.toContain('more');
    });
  });
});

describe('useContainerActions mutants: delete', () => {
  const web = makeContainer({ id: 'container-1', name: 'web' });

  it('tracks the delete under the container id while it runs and clears it afterwards', async () => {
    const { composable } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    let release!: (value: unknown) => void;
    mocks.deleteContainer.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    composable.confirmDelete('web');

    const pending = lastDialog().accept();
    await nextTick();
    expect(composable.actionInProgress.value.get('container-1')).toBe('delete');
    expect(composable.actionInProgress.value.has('web')).toBe(false);

    release({});
    await pending;
    expect(composable.actionInProgress.value.size).toBe(0);
  });

  it('deletes without a selected container and reports success', async () => {
    const { composable, closePanel, closeFullPage } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    composable.confirmDelete('web');

    await lastDialog().accept();

    expect(mocks.deleteContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.deleted', { name: 'web' }),
    );
    expect(closePanel).not.toHaveBeenCalled();
    expect(closeFullPage).not.toHaveBeenCalled();
  });

  it('shows the localized failure and frees the container when the error carries no message', async () => {
    const { composable, error } = await mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
    });
    mocks.deleteContainer.mockRejectedValueOnce({});
    composable.confirmDelete('web');

    await lastDialog().accept();

    const detail = tt('containerComponents.actionToasts.deleteFailedDetail', { name: 'web' });
    expect(error.value).toBe(detail);
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.deleteFailedTitle', { name: 'web' }),
      detail,
    );
    expect(composable.actionInProgress.value.size).toBe(0);
  });
});

describe('useContainerActions mutants: scan, recheck, skip, force update and cancel', () => {
  const web = makeContainer({ id: 'container-1', name: 'web', newTag: '1.1.0' });

  async function mountWeb(extra: Parameters<typeof mountActionsHarness>[0] = {}) {
    return mountActionsHarness({
      containers: [web],
      containerIdMap: { web: 'container-1' },
      ...extra,
    });
  }

  it('toasts a started scan and keeps the row scanning until the completion event', async () => {
    const { composable } = await mountWeb();

    await composable.scanContainer('web');

    expect(mocks.scanContainer).toHaveBeenCalledWith('container-1');
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.scanTriggered', { name: 'web' }),
    );
    expect(useScanLifecycle().isScanInFlight('container-1')).toBe(true);
  });

  it('reports a scan failure with the localized detail and releases the row', async () => {
    const { composable, error } = await mountWeb();
    mocks.scanContainer.mockRejectedValueOnce({});

    await composable.scanContainer('web');

    const detail = tt('containerComponents.actionToasts.scanFailedDetail', { name: 'web' });
    expect(error.value).toBe(detail);
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.scanFailedTitle', { name: 'web' }),
      detail,
    );
    expect(useScanLifecycle().isScanInFlight('container-1')).toBe(false);
  });

  const olderFailureAt = '2026-04-01T12:00:00.000Z';
  const newerFailureAt = '2026-04-02T12:00:00.000Z';
  const scanDetail = () => tt('containerComponents.actionToasts.scanFailedDetail', { name: 'web' });

  it.each([
    ['the stored scan is an error', { status: 'error', error: 'no database' }, 'no database'],
    ['the error scan has no message', { status: 'error' }, undefined],
    [
      'an earlier result was kept with a new failure',
      { status: 'passed', lastFailure: { failedAt: newerFailureAt, error: 'disk full' } },
      'disk full',
    ],
    [
      'the new failure has no message',
      { status: 'passed', lastFailure: { failedAt: newerFailureAt } },
      undefined,
    ],
  ])('reports a failed scan when %s', async (_label, scan, detail) => {
    const { composable, error } = await mountWeb({
      containers: [{ ...web, securityScanLastFailureAt: olderFailureAt }],
    });
    mocks.scanContainer.mockResolvedValueOnce({ security: { scan } });

    await composable.scanContainer('web');

    expect(error.value).toBe(detail ?? scanDetail());
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.scanFailedTitle', { name: 'web' }),
      detail ?? scanDetail(),
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it.each([
    ['there is no new failure', { status: 'passed' }],
    [
      'the only failure is the one already there before the click',
      { status: 'blocked', lastFailure: { failedAt: olderFailureAt, error: 'disk full' } },
    ],
  ])('toasts success when %s', async (_label, scan) => {
    const { composable, error } = await mountWeb({
      containers: [{ ...web, securityScanLastFailureAt: olderFailureAt }],
    });
    mocks.scanContainer.mockResolvedValueOnce({ security: { scan } });

    await composable.scanContainer('web');

    expect(error.value).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.scanTriggered', { name: 'web' }),
    );
  });

  const runningAt = '2026-04-03T12:00:00.000Z';
  const running = { status: 'passed', scannedAt: runningAt };

  it.each([
    ['with a message', 'registry timed out'],
    ['without a message', undefined],
  ])('reports a failed update image scan from this request %s', async (_label, message) => {
    const { composable, error } = await mountWeb();
    mocks.scanContainer.mockResolvedValueOnce({
      security: {
        scan: running,
        updateScan: { status: 'error', scannedAt: '2026-04-03T12:00:05.000Z', error: message },
      },
    });

    await composable.scanContainer('web');

    expect(error.value).toBe(message ?? scanDetail());
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.scanFailedTitle', { name: 'web' }),
      message ?? scanDetail(),
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the failed update scan is left from an earlier request',
      running,
      { status: 'error', scannedAt: olderFailureAt },
    ],
    ['the update image was scanned', running, { status: 'blocked', scannedAt: runningAt }],
    ['the response has no running scan', undefined, { status: 'error', scannedAt: runningAt }],
    ['the failed update scan has no time', running, { status: 'error' }],
  ])('toasts success when %s', async (_label, scan, updateScan) => {
    const { composable } = await mountWeb();
    mocks.scanContainer.mockResolvedValueOnce({ security: { scan, updateScan } });

    await composable.scanContainer('web');

    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalled();
  });

  it('reports a new failure for a container that is not in the loaded list', async () => {
    const { composable, error } = await mountWeb({ containers: [] });
    mocks.scanContainer.mockResolvedValueOnce({
      security: {
        scan: { status: 'passed', lastFailure: { failedAt: newerFailureAt, error: 'disk full' } },
      },
    });

    await composable.scanContainer('web');

    expect(error.value).toBe('disk full');
  });

  it('shows the lookup error when a recheck fails and no update is known', async () => {
    const { composable, error } = await mountWeb();
    mocks.refreshContainer.mockResolvedValueOnce({
      id: 'container-1',
      updateAvailable: false,
      error: { message: '401 Unauthorized' },
    });

    await composable.recheckContainer('web');

    expect(error.value).toBe('401 Unauthorized');
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.recheckFailedTitle', { name: 'web' }),
      '401 Unauthorized',
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastWarning).not.toHaveBeenCalled();
    expect(composable.recheckingContainerId.value).toBeNull();
  });

  it('only warns when a recheck error still came with an update', async () => {
    const { composable, error } = await mountWeb();
    mocks.refreshContainer.mockResolvedValueOnce({
      id: 'container-1',
      updateAvailable: true,
      error: { message: 'digest lookup timed out' },
    });

    await composable.recheckContainer('web');

    expect(error.value).toBeNull();
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.recheckFailedTitle', { name: 'web' }),
      'digest lookup timed out',
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it('toasts a completed recheck while holding the recheck marker only during the request', async () => {
    const { composable } = await mountWeb();
    let release!: (value: unknown) => void;
    mocks.refreshContainer.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const pending = composable.recheckContainer('web');
    await nextTick();
    expect(composable.recheckingContainerId.value).toBe('container-1');

    release({ id: 'container-1' });
    await pending;

    expect(composable.recheckingContainerId.value).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.recheckComplete', { name: 'web' }),
    );
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it('warns that the container was not found when the recheck returns nothing', async () => {
    const { composable } = await mountWeb();
    mocks.refreshContainer.mockResolvedValueOnce(undefined);

    await composable.recheckContainer('web');

    expect(mocks.toastWarning).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.recheckNotFound', { name: 'web' }),
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(composable.recheckingContainerId.value).toBeNull();
  });

  it('does nothing when the recheck target cannot be resolved to a container id', async () => {
    const { composable, error } = await mountWeb();

    await composable.recheckContainer('ghost');

    expect(mocks.refreshContainer).not.toHaveBeenCalled();
    expect(composable.recheckingContainerId.value).toBeNull();
    expect(error.value).toBeNull();
  });

  it('reports a recheck failure with the localized detail', async () => {
    const { composable, error } = await mountWeb();
    mocks.refreshContainer.mockRejectedValueOnce({});

    await composable.recheckContainer('web');

    const detail = tt('containerComponents.actionToasts.recheckFailedDetail', { name: 'web' });
    expect(error.value).toBe(detail);
    expect(mocks.toastError).toHaveBeenCalledWith(
      tt('containerComponents.actionToasts.recheckFailedTitle', { name: 'web' }),
      detail,
    );
    expect(composable.recheckingContainerId.value).toBeNull();
  });

  describe('skip current update', () => {
    const other = makeContainer({ id: 'container-2', name: 'other', newTag: '2.0.0' });
    const detailRefreshCalls = () =>
      mocks.getBackups.mock.calls.length +
      mocks.getContainerUpdateOperations.mock.calls.length +
      mocks.getContainerTriggersWithReasons.mock.calls.length;

    async function mountSelected(tab: string) {
      vi.useFakeTimers();
      const harness = await mountActionsHarness({
        containers: [web, other],
        containerIdMap: { web: 'container-1', other: 'container-2' },
        selectedContainer: web,
        activeDetailTab: tab,
      });
      mocks.getBackups.mockClear();
      mocks.getContainerUpdateOperations.mockClear();
      mocks.getContainerTriggersWithReasons.mockClear();
      return harness;
    }

    it('applies the skip with its localized toast and remembers it', async () => {
      const { composable } = await mountSelected('overview');

      await composable.skipUpdate('web');

      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'skip-current', {});
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        tt('containerComponents.policy.toasts.skipped', { name: 'web' }),
      );
      expect(composable.skippedUpdates.value.has('web')).toBe(true);
    });

    it('does not refresh the action tab when the actions tab is closed', async () => {
      const { composable } = await mountSelected('overview');

      await composable.skipUpdate(web);

      expect(detailRefreshCalls()).toBe(0);
    });

    it('does not refresh the action tab when a different container was skipped', async () => {
      const { composable } = await mountSelected('actions');

      await composable.skipUpdate(other);

      expect(detailRefreshCalls()).toBe(0);
    });

    it('refreshes the action tab when the selected container was skipped on the actions tab', async () => {
      const { composable } = await mountSelected('actions');

      await composable.skipUpdate(web);

      expect(mocks.getBackups).toHaveBeenCalledTimes(1);
    });
  });

  describe('force update', () => {
    it('clears the policy, then updates, and treats a no-update error as already up to date', async () => {
      const { composable } = await mountWeb({ selectedContainer: web });
      mocks.updateContainer.mockRejectedValueOnce(new Error(STALE_MESSAGE));
      composable.confirmForceUpdate('web');

      await lastDialog().accept();

      expect(mocks.updateContainerPolicy).toHaveBeenCalledWith('container-1', 'clear', {});
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        tt('containerComponents.policy.toasts.clearPolicy'),
      );
      expect(mocks.updateContainer).toHaveBeenCalledWith('container-1');
      expect(mocks.toastInfo).toHaveBeenCalledWith(
        tt('containersView.toast.alreadyUpToDate', { name: 'web' }),
      );
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it('announces a started force update', async () => {
      const { composable } = await mountWeb({ selectedContainer: web });
      composable.confirmForceUpdate('web');

      await lastDialog().accept();

      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        tt('containersView.toast.forceUpdateStarted', { name: 'web' }),
      );
    });
  });

  describe('cancel update', () => {
    it('shows the localized failure when the error has no message or status', async () => {
      seedActiveOperation(web, 'in-progress', { operationId: 'op-live' });
      const { composable } = await mountWeb();
      mocks.cancelUpdateOperation.mockRejectedValueOnce({});

      await composable.cancelUpdate(web);

      expect(mocks.cancelUpdateOperation).toHaveBeenCalledWith('op-live');
      expect(mocks.toastError).toHaveBeenCalledWith(
        tt('containerComponents.actionToasts.cancelFailed', { name: 'web' }),
      );
    });

    it('shows the thrown message when the error has one', async () => {
      seedActiveOperation(web, 'in-progress', { operationId: 'op-live' });
      const { composable } = await mountWeb();
      mocks.cancelUpdateOperation.mockRejectedValueOnce(new Error('daemon down'));

      await composable.cancelUpdate(web);

      expect(mocks.toastError).toHaveBeenCalledWith('daemon down');
    });
  });
});
