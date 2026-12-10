import type { Container } from '../../../model/container.js';
import {
  clearImagePreload,
  getImagePreload,
  peekImagePreload,
  resetImagePreloads,
} from '../../../updates/image-preload-state.js';
import ImagePreloader, {
  type ImagePreloaderHost,
  PRELOAD_RETRY_AFTER_MS,
} from './ImagePreloader.js';

const mocks = vi.hoisted(() => ({
  registerContainerReport: vi.fn(),
  registerContainerRemoved: vi.fn(),
  getState: vi.fn(),
  getUpdateMode: vi.fn(),
  getActiveOperationByContainerId: vi.fn(),
  selectActionTrigger: vi.fn(),
  classifyApprovalCandidate: vi.fn(),
  computeUpdateEligibility: vi.fn(),
  getContainerMaintenanceWindowOpen: vi.fn(),
  chooseApprovalCandidate: vi.fn(),
  resolveUpdateModeCeiling: vi.fn(),
}));

vi.mock('../../../event/index.js', () => ({
  registerContainerReport: mocks.registerContainerReport,
  registerContainerRemoved: mocks.registerContainerRemoved,
}));
vi.mock('../../../registry/index.js', () => ({ getState: mocks.getState }));
vi.mock('../../../store/settings.js', () => ({ getUpdateMode: mocks.getUpdateMode }));
vi.mock('../../../store/update-operation.js', () => ({
  getActiveOperationByContainerId: mocks.getActiveOperationByContainerId,
}));
vi.mock('../../../model/action-policy.js', () => ({
  selectActionTrigger: mocks.selectActionTrigger,
}));
vi.mock('../../../model/approval.js', () => ({
  classifyApprovalCandidate: mocks.classifyApprovalCandidate,
  chooseApprovalCandidate: mocks.chooseApprovalCandidate,
}));
vi.mock('../../../model/group-policy.js', () => ({
  resolveUpdateModeCeiling: mocks.resolveUpdateModeCeiling,
}));
vi.mock('../../../model/update-eligibility.js', () => ({
  computeUpdateEligibility: mocks.computeUpdateEligibility,
}));
vi.mock('../../../model/watcher-maintenance-window.js', () => ({
  getContainerMaintenanceWindowOpen: mocks.getContainerMaintenanceWindowOpen,
}));

function makeContainer(overrides: Record<string, unknown> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    image: {
      name: 'org/web',
      registry: { name: 'hub', url: 'registry-1.docker.io' },
      tag: { value: '1.0.0' },
    },
    result: { tag: '1.1.0', digest: 'sha256:aaa' },
    labels: {},
    ...overrides,
  } as unknown as Container;
}

function makeHost(configuration: Record<string, unknown> = { preload: true }) {
  const dockerApi = { id: 'api' };
  const registry = {
    getAuthPull: vi.fn().mockResolvedValue({ username: 'u' }),
    getImageFullName: vi.fn((_image: unknown, ref: string) => `org/web@${ref}`),
  };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const host = {
    getId: () => 'docker.main',
    log,
    configuration,
    getWatcher: vi.fn(() => ({ dockerApi })),
    resolveRegistryManager: vi.fn(() => registry),
    getNewImageFullName: vi.fn(() => 'org/web:1.1.0'),
    isImageOnHost: vi.fn().mockResolvedValue(false),
    pullImage: vi.fn().mockResolvedValue(undefined),
    removeImage: vi.fn().mockResolvedValue(undefined),
    isRollbackTag: vi.fn().mockReturnValue(false),
  };
  return { host, dockerApi, registry, log };
}

function arrange(configuration?: Record<string, unknown>) {
  const parts = makeHost(configuration);
  const preloader = new ImagePreloader(parts.host as unknown as ImagePreloaderHost);
  return { ...parts, preloader };
}

/** Make every pull wait until the test settles it, in call order. */
function deferPulls(host: ReturnType<typeof makeHost>['host']) {
  const settlers: Array<() => void> = [];
  host.pullImage.mockImplementation(
    () => new Promise<void>((resolve) => settlers.push(() => resolve())),
  );
  return settlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetImagePreloads();
  mocks.getState.mockReturnValue({ trigger: {}, watcher: {} });
  mocks.getUpdateMode.mockReturnValue('auto');
  mocks.getActiveOperationByContainerId.mockReturnValue(undefined);
  mocks.selectActionTrigger.mockReturnValue({ triggerId: 'docker.main', state: 'manual' });
  mocks.computeUpdateEligibility.mockReturnValue({ eligible: true, blockers: [] });
  mocks.classifyApprovalCandidate.mockReturnValue('queue');
  mocks.getContainerMaintenanceWindowOpen.mockReturnValue(undefined);
  mocks.chooseApprovalCandidate.mockImplementation((container: Container) => container);
  mocks.resolveUpdateModeCeiling.mockReturnValue({ value: 'auto', source: 'global' });
});

describe('failed preload cool-down', () => {
  test('is fifteen minutes, retried at exactly that age and not a millisecond before', async () => {
    expect(PRELOAD_RETRY_AFTER_MS).toBe(900_000);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
      const { preloader, host } = arrange();
      host.pullImage.mockRejectedValueOnce(new Error('boom'));
      const container = makeContainer();
      await preloader.handleReport(container);
      await preloader.idle();
      expect(host.pullImage).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(PRELOAD_RETRY_AFTER_MS - 1);
      await preloader.handleReport(container);
      await preloader.idle();
      expect(host.pullImage).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      await preloader.handleReport(container);
      await preloader.idle();
      expect(host.pullImage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('failure reporting', () => {
  test('a pull failure is logged with its container and cause', async () => {
    const { preloader, host, log } = arrange();
    host.pullImage.mockRejectedValueOnce(new Error('boom'));
    await preloader.handleReport(makeContainer());
    await preloader.idle();
    expect(log.warn).toHaveBeenCalledWith('Preload failed for local_web (boom)');
  });

  test('a cleanup failure on report is logged with its container and cause', async () => {
    const { preloader, log } = arrange();
    await preloader.handleReport(makeContainer());
    await preloader.idle();
    vi.spyOn(
      preloader as unknown as { releaseImage: () => Promise<boolean> },
      'releaseImage',
    ).mockRejectedValueOnce(new Error('unexpected'));
    await preloader.handleReport(makeContainer({ result: { tag: '1.0.0' } }));
    await preloader.idle();
    expect(log.warn).toHaveBeenCalledWith('Preload cleanup for local_web (unexpected)');
  });

  test('a cleanup failure on container removal is logged as a cleanup', async () => {
    const { preloader, log } = arrange();
    await preloader.handleReport(makeContainer());
    await preloader.idle();
    preloader.start();
    const removed = mocks.registerContainerRemoved.mock.calls[0][0];
    vi.spyOn(
      preloader as unknown as { releaseImage: () => Promise<boolean> },
      'releaseImage',
    ).mockRejectedValueOnce(new Error('unexpected'));
    removed(makeContainer());
    await preloader.idle();
    expect(log.warn).toHaveBeenCalledWith('Preload cleanup (unexpected)');
    preloader.stop();
  });

  test('a removal rejected with no error object is warned about and defers the replacement', async () => {
    const { preloader, host, log } = arrange({ preload: true, preloadconcurrency: 1 });
    await preloader.handleReport(makeContainer());
    await preloader.idle();
    host.removeImage.mockRejectedValueOnce(undefined);
    await preloader.handleReport(makeContainer({ result: { tag: '1.1.0', digest: 'sha256:bbb' } }));
    await preloader.idle();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('could not be removed'));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Preload deferred'));
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Preload failed'));

    // The failed cleanup must have given its concurrency slot back.
    await preloader.handleReport(makeContainer({ result: { tag: '1.1.0', digest: 'sha256:bbb' } }));
    await preloader.idle();
    expect(host.pullImage).toHaveBeenCalledTimes(2);
  });

  test('cleanup of a container that never preloaded stays silent', async () => {
    const { preloader, host, log } = arrange();
    await preloader.handleReport(makeContainer({ result: { tag: '1.0.0' } }));
    await preloader.idle();
    expect(host.removeImage).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('decisions', () => {
  test('another action owning the container is named in the reason', () => {
    mocks.selectActionTrigger.mockReturnValue({ triggerId: 'docker.other', state: 'manual' });
    const { preloader } = arrange();
    expect(preloader.evaluate(makeContainer())).toEqual({
      preload: false,
      reason: 'another action owns this container',
    });
  });

  test('a running update is named in the reason', () => {
    mocks.getActiveOperationByContainerId.mockReturnValue({ id: 'op' });
    const { preloader } = arrange();
    expect(preloader.evaluate(makeContainer())).toEqual({
      preload: false,
      reason: 'an update is already running',
    });
  });

  test('an update that installs on its own is refused with its reason', () => {
    mocks.classifyApprovalCandidate.mockReturnValue('auto-dispatch');
    const { preloader } = arrange();
    expect(preloader.evaluate(makeContainer())).toEqual({
      preload: false,
      reason: 'update is not held, it installs on its own',
    });
  });

  test('an auto-dispatch update with a hold blocker still preloads', () => {
    mocks.classifyApprovalCandidate.mockReturnValue('auto-dispatch');
    mocks.computeUpdateEligibility.mockReturnValue({
      eligible: false,
      blockers: [{ reason: 'maintenance-window-closed' }],
    });
    const { preloader } = arrange();
    expect(preloader.evaluate(makeContainer())).toEqual({ preload: true });
  });

  test('a refused decision from a report never starts a pull', async () => {
    mocks.classifyApprovalCandidate.mockReturnValue('auto-dispatch');
    const { preloader, host } = arrange();
    await preloader.handleReport(makeContainer());
    await preloader.idle();
    expect(host.pullImage).not.toHaveBeenCalled();
    expect(host.resolveRegistryManager).not.toHaveBeenCalled();
    expect(peekImagePreload(makeContainer())).toBeUndefined();
  });
});

describe('task tracking', () => {
  test('settled work is forgotten', async () => {
    const { preloader } = arrange();
    await preloader.handleReport(makeContainer());
    await preloader.idle();
    await Promise.resolve();
    expect((preloader as unknown as { pulling: Set<Promise<void>> }).pulling.size).toBe(0);
  });
});

describe('registry resolution', () => {
  test('the manager is resolved with the anonymous fallback allowed', async () => {
    const { preloader, host, log } = arrange();
    const container = makeContainer();
    await preloader.handleReport(container);
    await preloader.idle();
    expect(host.resolveRegistryManager).toHaveBeenCalledWith(container, log, {
      allowAnonymousFallback: true,
    });
  });
});

describe('recorded state while a pull is in flight', () => {
  test('a fresh preload is pending under the resolved image reference', async () => {
    const { preloader, host } = arrange();
    const settlers = deferPulls(host);
    const container = makeContainer();
    await preloader.handleReport(container);
    await vi.waitFor(() => expect(host.pullImage).toHaveBeenCalledTimes(1));
    expect(getImagePreload(container)).toMatchObject({
      status: 'pending',
      image: 'org/web@sha256:aaa',
    });
    settlers[0]();
    await preloader.idle();
  });

  test('a done entry stays done while the host is rechecked', async () => {
    const { preloader, host } = arrange();
    const container = makeContainer();
    await preloader.handleReport(container);
    await preloader.idle();
    expect(getImagePreload(container)?.status).toBe('done');

    let answer: (onHost: boolean) => void = () => undefined;
    host.isImageOnHost.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    await preloader.handleReport(container);
    await vi.waitFor(() => expect(host.isImageOnHost).toHaveBeenCalledTimes(2));
    expect(getImagePreload(container)?.status).toBe('done');
    answer(true);
    await preloader.idle();
    expect(getImagePreload(container)?.status).toBe('done');
  });

  test('the pending stamp is not refreshed while the host is inspected', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
      const { preloader, host } = arrange();
      let answer: (onHost: boolean) => void = () => undefined;
      host.isImageOnHost.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (answer = resolve)),
      );
      const settlers = deferPulls(host);
      const container = makeContainer();
      await preloader.handleReport(container);
      await vi.waitFor(() => expect(host.isImageOnHost).toHaveBeenCalledTimes(1));

      vi.setSystemTime(new Date('2026-12-01T00:00:05Z'));
      answer(false);
      await vi.waitFor(() => expect(host.pullImage).toHaveBeenCalledTimes(1));
      expect(getImagePreload(container)?.updatedAt).toBe('2026-12-01T00:00:00.000Z');
      settlers[0]();
      await preloader.idle();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a pull that finishes after its entry was cleared records nothing', async () => {
    const { preloader, host, log } = arrange();
    const settlers = deferPulls(host);
    const container = makeContainer();
    await preloader.handleReport(container);
    await vi.waitFor(() => expect(host.pullImage).toHaveBeenCalledTimes(1));
    clearImagePreload(container);
    settlers[0]();
    await preloader.idle();
    expect(peekImagePreload(container)).toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('concurrency accounting', () => {
  test('a finished preload frees exactly one of the host slots', async () => {
    const { preloader, host, log } = arrange({ preload: true, preloadconcurrency: 2 });
    const settlers = deferPulls(host);
    const containers = ['a', 'b', 'c', 'd'].map((name) =>
      makeContainer({
        id: `id-${name}`,
        name,
        result: { tag: '1.1.0', digest: `sha256:${name}` },
      }),
    );

    await preloader.handleReport(containers[0]);
    await vi.waitFor(() => expect(host.pullImage).toHaveBeenCalledTimes(1));
    await preloader.handleReport(containers[1]);
    await vi.waitFor(() => expect(host.pullImage).toHaveBeenCalledTimes(2));

    settlers[0]();
    await vi.waitFor(() => expect(getImagePreload(containers[0])?.status).toBe('done'));

    // One slot is free again, and only one.
    await preloader.handleReport(containers[2]);
    await vi.waitFor(() => expect(host.pullImage).toHaveBeenCalledTimes(3));
    await preloader.handleReport(containers[3]);
    await vi.waitFor(() =>
      expect(log.debug).toHaveBeenCalledWith(
        expect.stringContaining('2 preload(s) already running'),
      ),
    );
    expect(host.pullImage).toHaveBeenCalledTimes(3);

    settlers[1]();
    settlers[2]();
    await preloader.idle();
    expect((preloader as unknown as { inFlight: Map<string, number> }).inFlight.size).toBe(0);
  });
});
