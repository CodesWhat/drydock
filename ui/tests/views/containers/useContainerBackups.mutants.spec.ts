import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { ApiError } from '@/utils/error';
import {
  formatOperationPhase,
  formatOperationStatus,
  formatRollbackReason,
  formatTimestamp,
  useContainerBackups,
} from '@/views/containers/useContainerBackups';

const mocks = vi.hoisted(() => ({
  getBackups: vi.fn(),
  rollback: vi.fn(),
  getContainerUpdateOperations: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/services/backup', () => ({
  getBackups: mocks.getBackups,
  rollback: mocks.rollback,
}));

vi.mock('@/services/container', () => ({
  getContainerUpdateOperations: mocks.getContainerUpdateOperations,
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: mocks.toastSuccess, error: mocks.toastError }),
}));

const keyT = (key: string) => `T(${key})`;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('formatTimestamp', () => {
  it('returns an unparseable timestamp unchanged', () => {
    expect(formatTimestamp('not-a-date')).toBe('not-a-date');
    expect(formatTimestamp('not-a-date', keyT)).toBe('not-a-date');
  });

  it('formats a parseable timestamp with the same Date API', () => {
    const iso = '2026-03-04T05:06:07.000Z';
    expect(formatTimestamp(iso)).toBe(new Date(iso).toLocaleString());
    expect(formatTimestamp(iso, keyT)).toBe(new Date(iso).toLocaleString());
  });

  it('treats an empty timestamp as unknown', () => {
    expect(formatTimestamp('')).toBe('Unknown');
    expect(formatTimestamp('', keyT)).toBe('T(containerComponents.backups.timestampUnknown)');
  });
});

describe('operation value formatting', () => {
  it('returns a lowercase unknown marker for non-string values', () => {
    expect(formatOperationPhase(undefined)).toBe('unknown');
    expect(formatOperationStatus(42)).toBe('unknown');
    expect(formatRollbackReason(null)).toBe('unknown');
    expect(formatOperationPhase({}, keyT)).toBe('T(containerComponents.sideTabContent.unknown)');
  });

  it('normalizes separators, case and padding into a readable label without a translator', () => {
    expect(formatOperationPhase('  New_Created ')).toBe('new created');
    expect(formatOperationPhase('pull--failed')).toBe('pull failed');
    expect(formatOperationPhase('a__b')).toBe('a b');
    expect(formatOperationPhase('a _ b')).toBe('a b');
    expect(formatOperationPhase('a  b')).toBe('a b');
    expect(formatOperationPhase('A\t\tB')).toBe('a b');
    expect(formatOperationStatus('FAILED')).toBe('failed');
  });

  it('never calls a translator that was not supplied, even for known codes', () => {
    expect(formatOperationStatus('in-progress')).toBe('in progress');
    expect(formatOperationPhase('health-gate-passed')).toBe('health gate passed');
    expect(formatRollbackReason('update-runtime-failed')).toBe('update runtime failed');
  });

  it('translates every known update phase and status under its kebab-case code', () => {
    expect(formatOperationPhase('Pull_Failed', keyT)).toBe(
      'T(containerComponents.backups.operationValues.pull-failed)',
    );
    expect(formatOperationPhase('sbom generating', keyT)).toBe(
      'T(containerComponents.backups.operationValues.sbom-generating)',
    );
    for (const status of ['queued', 'in-progress', 'succeeded', 'rolled-back', 'failed']) {
      expect(formatOperationStatus(status, keyT)).toBe(
        `T(containerComponents.backups.operationValues.${status})`,
      );
    }
  });

  it('falls back to the label for codes the translator has no entry for', () => {
    expect(formatOperationPhase('something_new', keyT)).toBe('something new');
    expect(formatOperationStatus('weird', keyT)).toBe('weird');
    expect(formatRollbackReason('other-reason', keyT)).toBe('other reason');
  });

  it.each([
    'update-runtime-failed',
    'create-new-failed',
    'stop-old-failed',
    'start-new-failed',
    'health-gate-failed',
    'cancelled',
    'compose-runtime-refresh-failed',
  ])('translates the rollback reason %s', (reason) => {
    expect(formatRollbackReason(reason, keyT)).toBe(
      `T(containerComponents.backups.operationValues.${reason})`,
    );
    expect(formatRollbackReason(reason.replaceAll('-', '_').toUpperCase(), keyT)).toBe(
      `T(containerComponents.backups.operationValues.${reason})`,
    );
  });

  it('does not treat an update status as a rollback reason', () => {
    expect(formatRollbackReason('succeeded', keyT)).toBe('succeeded');
  });
});

describe('useContainerBackups (mutation pins)', () => {
  const mountedWrappers: VueWrapper[] = [];

  async function mountBackups(
    options: {
      containerId?: string | undefined;
      containerKey?: string | undefined;
      actionsEnabled?: boolean;
      skipped?: string[];
    } = {},
  ) {
    const hasId = 'containerId' in options;
    const hasKey = 'containerKey' in options;
    const selectedContainerId = ref<string | undefined>(hasId ? options.containerId : 'c1');
    const selectedContainerKey = ref<string | undefined>(hasKey ? options.containerKey : 'key-1');
    const skippedUpdates = ref(new Set<string>(options.skipped ?? []));
    const containerActionsEnabled = ref(options.actionsEnabled ?? true);
    const containerActionsDisabledReason = ref('Actions are disabled by policy');
    const loadContainers = vi.fn().mockResolvedValue(undefined);
    let composable!: ReturnType<typeof useContainerBackups>;
    const Harness = defineComponent({
      setup() {
        composable = useContainerBackups({
          selectedContainerId,
          selectedContainerKey,
          skippedUpdates,
          containerActionsEnabled,
          containerActionsDisabledReason,
          loadContainers,
        });
        return () => h('div');
      },
    });
    mountedWrappers.push(mount(Harness));
    await flushPromises();
    return { composable, loadContainers, skippedUpdates, selectedContainerId };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getBackups.mockResolvedValue([]);
    mocks.rollback.mockResolvedValue(undefined);
    mocks.getContainerUpdateOperations.mockResolvedValue([]);
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
  });

  it('starts with nothing loading and no messages', async () => {
    const { composable } = await mountBackups();
    expect(composable.backupsLoading.value).toBe(false);
    expect(composable.updateOperationsLoading.value).toBe(false);
    expect(composable.rollbackInProgress.value).toBeNull();
    expect(composable.rollbackMessage.value).toBeNull();
    expect(composable.rollbackError.value).toBeNull();
    expect(composable.updateOperationsError.value).toBeNull();
    expect(composable.detailBackups.value).toEqual([]);
    expect(composable.detailUpdateOperations.value).toEqual([]);
  });

  it('clears backups, operations and the operations error', async () => {
    const { composable } = await mountBackups();
    composable.detailBackups.value = [{ id: 'b1' }] as never;
    composable.detailUpdateOperations.value = [{ id: 'o1' }] as never;
    composable.updateOperationsError.value = 'boom';
    composable.rollbackError.value = 'kept';

    composable.clearBackupsDetails();

    expect(composable.detailBackups.value).toEqual([]);
    expect(composable.detailUpdateOperations.value).toEqual([]);
    expect(composable.updateOperationsError.value).toBeNull();
    expect(composable.rollbackError.value).toBe('kept');
  });

  it('resets the rollback and operations messages', async () => {
    const { composable } = await mountBackups();
    composable.rollbackMessage.value = 'done';
    composable.rollbackError.value = 'bad';
    composable.updateOperationsError.value = 'ops bad';

    composable.resetBackupsMessages();

    expect(composable.rollbackMessage.value).toBeNull();
    expect(composable.rollbackError.value).toBeNull();
    expect(composable.updateOperationsError.value).toBeNull();
  });

  it('loads backups for the selected container and tracks loading', async () => {
    const pending = deferred<unknown[]>();
    mocks.getBackups.mockReturnValue(pending.promise);
    const { composable } = await mountBackups();

    const load = composable.loadDetailBackups();
    expect(composable.backupsLoading.value).toBe(true);
    pending.resolve([{ id: 'b1' }]);
    await load;

    expect(mocks.getBackups).toHaveBeenCalledWith('c1');
    expect(composable.detailBackups.value).toEqual([{ id: 'b1' }]);
    expect(composable.backupsLoading.value).toBe(false);
  });

  it('reports the localized load failure when the backups request rejects without a message', async () => {
    mocks.getBackups.mockRejectedValue({});
    const { composable } = await mountBackups();

    await composable.loadDetailBackups();

    expect(composable.rollbackError.value).toBe('Failed to load backups');
    expect(composable.detailBackups.value).toEqual([]);
  });

  it('clears the operations and skips the request when no container is selected', async () => {
    const { composable } = await mountBackups({ containerId: undefined });
    composable.detailUpdateOperations.value = [{ id: 'stale' }] as never;
    composable.updateOperationsError.value = 'stale error';

    await composable.loadDetailUpdateOperations();

    expect(mocks.getContainerUpdateOperations).not.toHaveBeenCalled();
    expect(composable.detailUpdateOperations.value).toEqual([]);
    expect(composable.updateOperationsError.value).toBeNull();
    expect(composable.updateOperationsLoading.value).toBe(false);
  });

  it('loads update operations, tracking loading and clearing an earlier error first', async () => {
    const pending = deferred<unknown[]>();
    mocks.getContainerUpdateOperations.mockReturnValue(pending.promise);
    const { composable } = await mountBackups();
    composable.updateOperationsError.value = 'earlier failure';

    const load = composable.loadDetailUpdateOperations();
    expect(composable.updateOperationsLoading.value).toBe(true);
    expect(composable.updateOperationsError.value).toBeNull();
    pending.resolve([{ id: 'o1' }]);
    await load;

    expect(mocks.getContainerUpdateOperations).toHaveBeenCalledWith('c1');
    expect(composable.detailUpdateOperations.value).toEqual([{ id: 'o1' }]);
    expect(composable.updateOperationsLoading.value).toBe(false);
    expect(composable.updateOperationsError.value).toBeNull();
  });

  it('uses the localized fallback when the operations request rejects without a message', async () => {
    mocks.getContainerUpdateOperations.mockRejectedValue({ status: 500 });
    const { composable } = await mountBackups();
    composable.detailUpdateOperations.value = [{ id: 'stale' }] as never;

    await composable.loadDetailUpdateOperations();

    expect(composable.updateOperationsError.value).toBe('Failed to load update operation history');
    expect(composable.detailUpdateOperations.value).toEqual([]);
    expect(composable.updateOperationsLoading.value).toBe(false);
  });

  it('keeps the error message of an operations failure that has one', async () => {
    mocks.getContainerUpdateOperations.mockRejectedValue(new Error('ops exploded'));
    const { composable } = await mountBackups();

    await composable.loadDetailUpdateOperations();

    expect(composable.updateOperationsError.value).toBe('ops exploded');
  });

  describe('rollbackToBackup', () => {
    it('refuses with the disabled reason and does nothing else when actions are disabled', async () => {
      const { composable, loadContainers } = await mountBackups({ actionsEnabled: false });
      composable.rollbackMessage.value = 'earlier message';

      await composable.rollbackToBackup('b1');

      expect(composable.rollbackError.value).toBe('Actions are disabled by policy');
      expect(composable.rollbackMessage.value).toBeNull();
      expect(composable.rollbackInProgress.value).toBeNull();
      expect(mocks.rollback).not.toHaveBeenCalled();
      expect(loadContainers).not.toHaveBeenCalled();
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it('does nothing without a selected container', async () => {
      const { composable, loadContainers } = await mountBackups({ containerId: undefined });

      await composable.rollbackToBackup('b1');

      expect(mocks.rollback).not.toHaveBeenCalled();
      expect(composable.rollbackInProgress.value).toBeNull();
      expect(loadContainers).not.toHaveBeenCalled();
    });

    it('ignores a second rollback while one is running', async () => {
      const pending = deferred();
      mocks.rollback.mockReturnValue(pending.promise);
      const { composable } = await mountBackups();

      const first = composable.rollbackToBackup('b1');
      expect(composable.rollbackInProgress.value).toBe('b1');
      await composable.rollbackToBackup('b2');
      expect(mocks.rollback).toHaveBeenCalledTimes(1);
      expect(composable.rollbackInProgress.value).toBe('b1');

      pending.resolve();
      await first;
      expect(composable.rollbackInProgress.value).toBeNull();
    });

    it('marks the latest backup in progress and clears earlier messages while it runs', async () => {
      const pending = deferred();
      mocks.rollback.mockReturnValue(pending.promise);
      const { composable } = await mountBackups();
      composable.rollbackMessage.value = 'old message';
      composable.rollbackError.value = 'old error';

      const run = composable.rollbackToBackup();
      expect(composable.rollbackInProgress.value).toBe('latest');
      expect(composable.rollbackMessage.value).toBeNull();
      expect(composable.rollbackError.value).toBeNull();
      pending.resolve();
      await run;
    });

    it('rolls back to a selected backup, refreshes everything and reports success', async () => {
      const { composable, loadContainers, skippedUpdates } = await mountBackups({
        skipped: ['key-1', 'other'],
      });

      await composable.rollbackToBackup('b1');

      expect(mocks.rollback).toHaveBeenCalledWith('c1', 'b1');
      expect(composable.rollbackMessage.value).toBe('Rollback completed from selected backup');
      expect(composable.rollbackError.value).toBeNull();
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Rollback completed from selected backup');
      expect([...skippedUpdates.value]).toEqual(['other']);
      expect(loadContainers).toHaveBeenCalledTimes(1);
      expect(mocks.getBackups).toHaveBeenCalledWith('c1');
      expect(mocks.getContainerUpdateOperations).toHaveBeenCalledWith('c1');
      expect(composable.rollbackInProgress.value).toBeNull();
    });

    it('uses the latest-backup message when no backup id is given', async () => {
      const { composable } = await mountBackups();

      await composable.rollbackToBackup();

      expect(mocks.rollback).toHaveBeenCalledWith('c1', undefined);
      expect(composable.rollbackMessage.value).toBe('Rollback completed from latest backup');
      expect(mocks.toastSuccess).toHaveBeenCalledWith('Rollback completed from latest backup');
    });

    it('drops the empty skip key when the container has no key', async () => {
      const { composable, skippedUpdates } = await mountBackups({
        containerKey: undefined,
        skipped: ['', 'other'],
      });

      await composable.rollbackToBackup('b1');

      expect([...skippedUpdates.value]).toEqual(['other']);
    });

    it('waits for the container reload before refreshing backups and operations', async () => {
      const reload = deferred();
      const { composable, loadContainers } = await mountBackups();
      loadContainers.mockReturnValue(reload.promise);

      const run = composable.rollbackToBackup('b1');
      await flushPromises();
      expect(mocks.getBackups).not.toHaveBeenCalled();
      expect(mocks.getContainerUpdateOperations).not.toHaveBeenCalled();

      reload.resolve();
      await run;
      expect(mocks.getBackups).toHaveBeenCalledTimes(1);
      expect(mocks.getContainerUpdateOperations).toHaveBeenCalledTimes(1);
    });

    it('reports HTTP details and a titled toast when the rollback fails', async () => {
      mocks.rollback.mockRejectedValue(new ApiError('Conflict', 409));
      const { composable, loadContainers, skippedUpdates } = await mountBackups({
        skipped: ['key-1'],
      });

      await composable.rollbackToBackup('b1');

      expect(composable.rollbackError.value).toBe('Rollback failed: HTTP 409: Conflict');
      expect(composable.rollbackMessage.value).toBeNull();
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Rollback failed',
        'Rollback failed: HTTP 409: Conflict',
      );
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      expect(loadContainers).not.toHaveBeenCalled();
      expect([...skippedUpdates.value]).toEqual(['key-1']);
      expect(composable.rollbackInProgress.value).toBeNull();
    });

    it('falls back to the localized failure detail when the error carries no message', async () => {
      mocks.rollback.mockRejectedValue({});
      const { composable } = await mountBackups();

      await composable.rollbackToBackup('b1');

      expect(composable.rollbackError.value).toBe('Rollback failed');
    });
  });

  describe('localized wrappers', () => {
    it('format with the real translator', async () => {
      const { composable } = await mountBackups();
      expect(composable.formatOperationPhase('pull-failed')).toBe('Image pull failed');
      expect(composable.formatOperationStatus('rolled-back')).toBe('Rolled back');
      expect(composable.formatRollbackReason('cancelled')).toBe('Cancelled');
      expect(composable.formatTimestamp(undefined)).toBe('Unknown');
      expect(composable.formatOperationPhase(undefined)).toBe('Unknown');
    });
  });

  describe('getOperationStatusStyle', () => {
    it('maps each status to its badge colours', async () => {
      const { composable } = await mountBackups();
      const style = composable.getOperationStatusStyle;
      expect(style('succeeded')).toEqual({
        backgroundColor: 'var(--dd-success-muted)',
        color: 'var(--dd-success-badge)',
      });
      expect(style('SUCCEEDED')).toEqual(style('succeeded'));
      expect(style('rolled-back')).toEqual({
        backgroundColor: 'var(--dd-warning-muted)',
        color: 'var(--dd-warning-badge)',
      });
      expect(style('failed')).toEqual({
        backgroundColor: 'var(--dd-danger-muted)',
        color: 'var(--dd-danger-badge)',
      });
      const info = {
        backgroundColor: 'var(--dd-info-muted)',
        color: 'var(--dd-info-badge)',
      };
      expect(style('in-progress')).toEqual(info);
      expect(style(undefined)).toEqual(info);
      expect(style(null)).toEqual(info);
      expect(style('')).toEqual(info);
    });
  });
});
