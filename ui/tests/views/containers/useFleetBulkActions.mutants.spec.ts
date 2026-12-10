import { ref } from 'vue';
import { i18n } from '@/boot/i18n';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { resetDependencyGraphState } from '@/composables/useDependencyGraph';
import { updateContainerPolicy } from '@/services/container';
import type { UpdateMode } from '@/services/settings';
import type { Container } from '@/types/container';
import { mapApiContainer } from '@/utils/container-mapper';
import { useFleetBulkActions } from '@/views/containers/useFleetBulkActions';

vi.mock('@/services/container', () => ({ updateContainerPolicy: vi.fn() }));

const t = i18n.global.t;

function row(id: string, overrides: Partial<Container> = {}): Container {
  return {
    ...mapApiContainer({ id, name: id, image: { name: 'nginx', tag: { value: '1.0.0' } } }),
    newTag: '1.0.1',
    updateKind: 'patch',
    ...overrides,
  };
}

function harness(rows: Container[] = [row('one'), row('two', { agent: 'edge' })]) {
  const input = {
    containers: ref(rows),
    scope: ref(rows),
    containerActionsEnabled: ref(true),
    busy: ref(false),
    updateMode: ref<UpdateMode>('manual'),
    isContainerRowLocked: () => false,
    isContainerUpdateInProgress: () => false,
    isContainerUpdateQueued: () => false,
    groupKeyForContainer: () => undefined,
    confirmBulkUpdate: vi.fn(),
    loadContainers: vi.fn().mockResolvedValue(undefined),
    t,
  };
  return { input, actions: useFleetBulkActions(input), confirm: useConfirmDialog() };
}

describe('useFleetBulkActions mutation kills', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2099-01-01T12:00:00'));
    vi.mocked(updateContainerPolicy).mockReset().mockResolvedValue({});
    useConfirmDialog().dismiss();
    resetDependencyGraphState();
  });
  afterEach(() => {
    useConfirmDialog().dismiss();
    vi.useRealTimers();
  });

  it('starts with a 7 day duration, empty date and summary, and no warning', () => {
    const { actions } = harness();
    expect(actions.duration.value).toBe('7');
    expect(actions.date.value).toBe('');
    expect(actions.summary.value).toBe('');
    expect(actions.summaryWarning.value).toBe(false);
  });

  it('exposes the update and patch counts', () => {
    const { actions } = harness([row('a'), row('b'), row('c', { updateKind: 'minor' })]);
    expect(actions.updateCount.value).toBe(3);
    expect(actions.patchCount.value).toBe(2);
  });

  it('builds the day-based confirmation from the translated copy', () => {
    const { actions, confirm } = harness();
    actions.duration.value = '30';
    actions.snoozeAllPatch();
    const dialog = confirm.current.value!;
    expect(dialog.header).toBe(t('containerComponents.fleetBulk.snoozeConfirm', { count: 2 }));
    expect(dialog.message).toBe(
      [
        t('containerComponents.fleetBulk.snoozeScope', {
          duration: t('containerComponents.fleetBulk.days', { count: 30 }),
        }),
        '• one (Local watchers; one)',
        '• two (edge; two)',
      ].join('\n'),
    );
    expect(dialog.acceptLabel).toBe(t('containerComponents.fleetBulk.snoozePatch'));
    expect(dialog.rejectLabel).toBe(t('containerComponents.confirmDialogs.cancel'));
  });

  it('shows the chosen date in the confirmation and freezes it as a date snooze', async () => {
    const { actions, confirm } = harness();
    actions.duration.value = 'date';
    actions.date.value = '2099-04-14';
    actions.snoozeAllPatch();
    expect(confirm.current.value!.message.split('\n')[0]).toBe(
      t('containerComponents.fleetBulk.snoozeScope', { duration: '2099-04-14' }),
    );
    await confirm.accept();
    expect(updateContainerPolicy).toHaveBeenCalledTimes(2);
    expect(updateContainerPolicy).toHaveBeenCalledWith('one', 'snooze', {
      snoozeUntil: new Date('2099-04-14T23:59:59').toISOString(),
    });
  });

  it('writes the numeric day count for a day-based snooze', async () => {
    const { actions, confirm } = harness();
    actions.duration.value = '30';
    actions.snoozeAllPatch();
    await confirm.accept();
    expect(updateContainerPolicy).toHaveBeenCalledWith('one', 'snooze', { days: 30 });
    expect(updateContainerPolicy).toHaveBeenCalledWith('two', 'snooze', { days: 30 });
  });

  it('summarizes a clean run without a warning and clears an earlier warning', async () => {
    const { actions, confirm } = harness();
    vi.mocked(updateContainerPolicy).mockRejectedValueOnce(new Error('gone'));
    actions.snoozeAllPatch();
    await confirm.accept();
    expect(actions.summaryWarning.value).toBe(true);
    actions.snoozeAllPatch();
    await confirm.accept();
    expect(actions.summary.value).toBe(
      t('containerComponents.fleetBulk.snoozeResult', {
        succeeded: 2,
        failed: 0,
      }),
    );
    expect(actions.summaryWarning.value).toBe(false);
  });

  it('lists failed targets on their own lines without a refresh note', async () => {
    const { actions, confirm } = harness();
    vi.mocked(updateContainerPolicy).mockRejectedValueOnce(new Error('gone'));
    actions.snoozeAllPatch();
    await confirm.accept();
    expect(actions.summary.value).toBe(
      `${t('containerComponents.fleetBulk.snoozeResult', { succeeded: 1, failed: 1 })}\none (Local watchers; one)`,
    );
    expect(actions.summaryWarning.value).toBe(true);
  });

  it('flags a refresh failure on its own line even when every write succeeded', async () => {
    const { input, actions, confirm } = harness();
    input.loadContainers.mockRejectedValueOnce(new Error('refresh'));
    actions.snoozeAllPatch();
    await confirm.accept();
    expect(actions.summary.value).toBe(
      `${t('containerComponents.fleetBulk.snoozeResult', { succeeded: 2, failed: 0 })}\n${t('containerComponents.fleetBulk.refreshFailed')}`,
    );
    expect(actions.summaryWarning.value).toBe(true);
  });

  it('warns with the translated status when actions are disabled at acceptance', async () => {
    const { input, actions, confirm } = harness();
    actions.snoozeAllPatch();
    input.containerActionsEnabled.value = false;
    await confirm.accept();
    expect(actions.summary.value).toBe(t('containerComponents.fleetBulk.disabled'));
    expect(actions.summaryWarning.value).toBe(true);
  });

  it('warns with the busy copy when the fleet became busy before acceptance', async () => {
    const { input, actions, confirm } = harness();
    actions.snoozeAllPatch();
    input.busy.value = true;
    await confirm.accept();
    expect(actions.summary.value).toBe(t('containerComponents.fleetBulk.busy'));
    expect(actions.summaryWarning.value).toBe(true);
    expect(updateContainerPolicy).not.toHaveBeenCalled();
    expect(input.loadContainers).not.toHaveBeenCalled();
  });

  it('runs a confirmation only once even if its callback is invoked again after finishing', async () => {
    const { actions, confirm } = harness();
    actions.snoozeAllPatch();
    const callback = confirm.current.value!.accept!;
    await confirm.accept();
    const summary = actions.summary.value;
    expect(updateContainerPolicy).toHaveBeenCalledTimes(2);
    await callback();
    expect(updateContainerPolicy).toHaveBeenCalledTimes(2);
    expect(actions.summary.value).toBe(summary);
  });

  it('does not retry a confirmation that already reported busy', async () => {
    const { input, actions, confirm } = harness();
    actions.snoozeAllPatch();
    const callback = confirm.current.value!.accept!;
    input.busy.value = true;
    await confirm.accept();
    input.busy.value = false;
    await callback();
    expect(updateContainerPolicy).not.toHaveBeenCalled();
    expect(actions.summary.value).toBe(t('containerComponents.fleetBulk.busy'));
  });
});
