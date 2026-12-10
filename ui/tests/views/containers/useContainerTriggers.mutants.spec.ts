import { ref } from 'vue';
import {
  findDryRunActionTrigger,
  isDryRunActionTrigger,
  isManagedUpdateTrigger,
  useContainerTriggers,
} from '@/views/containers/useContainerTriggers';

const mocks = vi.hoisted(() => ({
  getContainerTriggersWithReasons: vi.fn(),
  runTrigger: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}|${JSON.stringify(params)}` : key,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: mocks.toastSuccess, error: mocks.toastError }),
}));

vi.mock('@/services/container', () => ({
  getContainerTriggersWithReasons: (...args: unknown[]) =>
    mocks.getContainerTriggersWithReasons(...args),
  runTrigger: (...args: unknown[]) => mocks.runTrigger(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const trigger = { type: 'docker', name: 'update', agent: 'edge1' };
const unassociated = [{ type: 'slack', name: 'ops', reason: 'threshold' }] as never;
const skips = [{ type: 'slack', name: 'ops', reason: 'x' }] as never;

function setup(overrides: Record<string, unknown> = {}) {
  const selectedContainerId = ref<string | undefined>('c1');
  const containerActionsEnabled = ref(true);
  const containerActionsDisabledReason = ref('actions are off');
  const loadContainers = vi.fn().mockResolvedValue(undefined);
  const refreshActionTabData = vi.fn().mockResolvedValue(undefined);
  const api = useContainerTriggers({
    selectedContainerId,
    containerActionsEnabled,
    containerActionsDisabledReason,
    loadContainers,
    refreshActionTabData,
    ...overrides,
  } as never);
  return {
    api,
    selectedContainerId,
    containerActionsEnabled,
    loadContainers,
    refreshActionTabData,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getContainerTriggersWithReasons.mockReset();
  mocks.runTrigger.mockReset();
});

describe('trigger classification helpers', () => {
  it('treats docker, dockercompose and portainer as managed update triggers', () => {
    expect(isManagedUpdateTrigger({ type: 'docker' })).toBe(true);
    expect(isManagedUpdateTrigger({ type: 'dockercompose' })).toBe(true);
    expect(isManagedUpdateTrigger({ type: 'portainer' })).toBe(true);
    expect(isManagedUpdateTrigger({ type: 'slack' })).toBe(false);
  });

  it('requires dryrun configuration to be exactly true', () => {
    expect(
      isDryRunActionTrigger({ type: 'docker', name: 'a', configuration: { dryrun: true } }),
    ).toBe(true);
    expect(
      isDryRunActionTrigger({ type: 'docker', name: 'a', configuration: { dryrun: 'true' } }),
    ).toBe(false);
    expect(isDryRunActionTrigger({ type: 'docker', name: 'a' })).toBe(false);
    expect(
      isDryRunActionTrigger({ type: 'slack', name: 'a', configuration: { dryrun: true } }),
    ).toBe(false);
  });

  it('finds the first dry-run action trigger', () => {
    const dry = { type: 'docker', name: 'dry', configuration: { dryrun: true } };
    expect(findDryRunActionTrigger([{ type: 'docker', name: 'live' }, dry])).toBe(dry);
    expect(findDryRunActionTrigger([{ type: 'docker', name: 'live' }])).toBeUndefined();
  });
});

describe('useContainerTriggers mutant kills', () => {
  it('starts with empty state', () => {
    const { api } = setup();
    expect(api.detailTriggers.value).toEqual([]);
    expect(api.unassociatedTriggers.value).toEqual([]);
    expect(api.notificationSkips.value).toEqual([]);
    expect(api.triggersLoading.value).toBe(false);
    expect(api.triggerRunInProgress.value).toBeNull();
    expect(api.triggerMessage.value).toBeNull();
    expect(api.triggerError.value).toBeNull();
  });

  it('builds trigger keys from id, agent, type and name', () => {
    const { api } = setup();
    expect(api.getTriggerKey({ id: 'abc', type: 'docker', name: 'n' })).toBe('abc');
    expect(api.getTriggerKey({ type: 'docker', name: 'n', agent: 'edge1' })).toBe('edge1.docker.n');
    expect(api.getTriggerKey({ type: 'docker', name: 'n' })).toBe('docker.n');
  });

  it('clears trigger details', () => {
    const { api } = setup();
    api.detailTriggers.value = [trigger];
    api.unassociatedTriggers.value = unassociated;
    api.notificationSkips.value = skips;
    api.clearTriggerDetails();
    expect(api.detailTriggers.value).toEqual([]);
    expect(api.unassociatedTriggers.value).toEqual([]);
    expect(api.notificationSkips.value).toEqual([]);
  });

  it('resets trigger messages', () => {
    const { api } = setup();
    api.triggerMessage.value = 'ok';
    api.triggerError.value = 'bad';
    api.resetTriggerMessages();
    expect(api.triggerMessage.value).toBeNull();
    expect(api.triggerError.value).toBeNull();
  });

  describe('loadDetailTriggers', () => {
    it('clears everything and skips the request without a selected container', async () => {
      const { api, selectedContainerId } = setup();
      selectedContainerId.value = undefined;
      api.detailTriggers.value = [trigger];
      api.unassociatedTriggers.value = unassociated;
      api.notificationSkips.value = skips;

      await api.loadDetailTriggers();

      expect(api.detailTriggers.value).toEqual([]);
      expect(api.unassociatedTriggers.value).toEqual([]);
      expect(api.notificationSkips.value).toEqual([]);
      expect(mocks.getContainerTriggersWithReasons).not.toHaveBeenCalled();
      expect(api.triggersLoading.value).toBe(false);
    });

    it('loads triggers, flags loading while pending and clears the previous error', async () => {
      const pending = deferred<unknown>();
      mocks.getContainerTriggersWithReasons.mockReturnValue(pending.promise);
      const { api } = setup();
      api.triggerError.value = 'old error';

      const run = api.loadDetailTriggers();
      expect(api.triggersLoading.value).toBe(true);
      expect(api.triggerError.value).toBeNull();
      expect(mocks.getContainerTriggersWithReasons).toHaveBeenCalledWith('c1');

      pending.resolve({
        data: [trigger],
        unassociatedTriggers: unassociated,
        notificationSkips: skips,
      });
      await run;

      expect(api.detailTriggers.value).toEqual([trigger]);
      expect(api.unassociatedTriggers.value).toEqual(unassociated);
      expect(api.notificationSkips.value).toEqual(skips);
      expect(api.triggersLoading.value).toBe(false);
    });

    it('drops a stale response and leaves loading to the newer load', async () => {
      const pending = deferred<unknown>();
      mocks.getContainerTriggersWithReasons.mockReturnValue(pending.promise);
      const { api, selectedContainerId } = setup();

      const run = api.loadDetailTriggers();
      selectedContainerId.value = 'c2';
      pending.resolve({
        data: [trigger],
        unassociatedTriggers: unassociated,
        notificationSkips: skips,
      });
      await run;

      expect(api.detailTriggers.value).toEqual([]);
      expect(api.unassociatedTriggers.value).toEqual([]);
      expect(api.notificationSkips.value).toEqual([]);
      expect(api.triggersLoading.value).toBe(true);
    });

    it('clears the lists and reports the error message when the load fails', async () => {
      const { api } = setup();
      api.detailTriggers.value = [trigger];
      api.unassociatedTriggers.value = unassociated;
      api.notificationSkips.value = skips;
      mocks.getContainerTriggersWithReasons.mockRejectedValue(new Error('server said no'));

      await api.loadDetailTriggers();

      expect(api.triggerError.value).toBe('server said no');
      expect(api.detailTriggers.value).toEqual([]);
      expect(api.unassociatedTriggers.value).toEqual([]);
      expect(api.notificationSkips.value).toEqual([]);
      expect(api.triggersLoading.value).toBe(false);
    });

    it('falls back to the translated load failure for a non-error rejection', async () => {
      const { api } = setup();
      mocks.getContainerTriggersWithReasons.mockRejectedValue(undefined);

      await api.loadDetailTriggers();

      expect(api.triggerError.value).toBe('containerComponents.triggers.toasts.loadFailed');
    });

    it('ignores a stale failure', async () => {
      const pending = deferred<unknown>();
      mocks.getContainerTriggersWithReasons.mockReturnValue(pending.promise);
      const { api, selectedContainerId } = setup();
      api.detailTriggers.value = [trigger];

      const run = api.loadDetailTriggers();
      selectedContainerId.value = 'c2';
      pending.reject(new Error('late failure'));
      await run;

      expect(api.triggerError.value).toBeNull();
      expect(api.detailTriggers.value).toEqual([trigger]);
      expect(api.triggersLoading.value).toBe(true);
    });
  });

  describe('runAssociatedTrigger', () => {
    it('reports the disabled reason without running when actions are disabled', async () => {
      const { api, containerActionsEnabled } = setup();
      containerActionsEnabled.value = false;
      api.triggerMessage.value = 'stale message';

      await api.runAssociatedTrigger(trigger);

      expect(api.triggerMessage.value).toBeNull();
      expect(api.triggerError.value).toBe('actions are off');
      expect(mocks.runTrigger).not.toHaveBeenCalled();
      expect(api.triggerRunInProgress.value).toBeNull();
    });

    it('does nothing without a selected container', async () => {
      const { api, selectedContainerId } = setup();
      selectedContainerId.value = undefined;

      await api.runAssociatedTrigger(trigger);

      expect(mocks.runTrigger).not.toHaveBeenCalled();
      expect(api.triggerRunInProgress.value).toBeNull();
    });

    it('does nothing while another trigger run is in progress', async () => {
      const { api } = setup();
      api.triggerRunInProgress.value = 'other.trigger';

      await api.runAssociatedTrigger(trigger);

      expect(mocks.runTrigger).not.toHaveBeenCalled();
      expect(api.triggerRunInProgress.value).toBe('other.trigger');
    });

    it('runs the trigger, reports success and refreshes in order', async () => {
      const calls: string[] = [];
      const pending = deferred<void>();
      mocks.runTrigger.mockImplementation(() => {
        calls.push('run');
        return pending.promise;
      });
      const { api, loadContainers, refreshActionTabData } = setup();
      loadContainers.mockImplementation(async () => {
        calls.push('load');
      });
      refreshActionTabData.mockImplementation(async () => {
        calls.push('refresh');
      });
      api.triggerError.value = 'old error';
      api.triggerMessage.value = 'old message';

      const run = api.runAssociatedTrigger(trigger);
      expect(api.triggerRunInProgress.value).toBe('edge1.docker.update');
      expect(api.triggerMessage.value).toBeNull();
      expect(api.triggerError.value).toBeNull();
      expect(mocks.runTrigger).toHaveBeenCalledWith({
        containerId: 'c1',
        triggerType: 'docker',
        triggerName: 'update',
        triggerAgent: 'edge1',
      });

      pending.resolve();
      await run;

      expect(api.triggerMessage.value).toBe(
        'containerComponents.triggers.toasts.ranSuccessfully|{"key":"edge1.docker.update"}',
      );
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        'containerComponents.triggers.toasts.ran|{"key":"edge1.docker.update"}',
      );
      expect(calls).toEqual(['run', 'load', 'refresh']);
      expect(api.triggerRunInProgress.value).toBeNull();
      expect(api.triggerError.value).toBeNull();
    });

    it('reports a failed run with the error message', async () => {
      mocks.runTrigger.mockRejectedValue(new Error('boom'));
      const { api, loadContainers, refreshActionTabData } = setup();

      await api.runAssociatedTrigger(trigger);

      expect(api.triggerError.value).toBe('boom');
      expect(mocks.toastError).toHaveBeenCalledWith(
        'containerComponents.triggers.toasts.failed|{"key":"edge1.docker.update"}',
        'boom',
      );
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      expect(loadContainers).not.toHaveBeenCalled();
      expect(refreshActionTabData).not.toHaveBeenCalled();
      expect(api.triggerRunInProgress.value).toBeNull();
    });

    it('falls back to the translated failure detail for a non-error rejection', async () => {
      mocks.runTrigger.mockRejectedValue(undefined);
      const { api } = setup();

      await api.runAssociatedTrigger(trigger);

      const detail =
        'containerComponents.triggers.toasts.failedDetail|{"key":"edge1.docker.update"}';
      expect(api.triggerError.value).toBe(detail);
      expect(mocks.toastError).toHaveBeenCalledWith(
        'containerComponents.triggers.toasts.failed|{"key":"edge1.docker.update"}',
        detail,
      );
    });
  });
});
