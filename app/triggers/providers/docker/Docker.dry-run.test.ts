import {
  configurationValid,
  createMockLog,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
  stubTriggerFlow,
} from './Docker.test.helpers.js';
import { cancelRollbackMonitor, registerRollbackMonitor } from './rollback-monitor-registry.js';

const backupStore = await import('../../../store/backup.js');
const { runHook } = await import('../../hooks/HookRunner.js');

registerCommonDockerBeforeEach();
const { mockInsertAudit } = getDockerTestMocks();

const SKIP_MESSAGE = 'Skip pre-update hook, backup and prune because dry-run mode is enabled';
const HOOK_LABELS = { 'dd.hook.pre': 'echo before', 'dd.hook.post': 'echo after' };

function auditActions() {
  return mockInsertAudit.mock.calls.map(([entry]) => entry.action);
}

function setUp({ dryrun = true } = {}) {
  docker.configuration = { ...configurationValid, dryrun, prune: true };
  const log = createMockLog('info', 'warn', 'debug', 'error');
  docker.log = { ...log, child: () => log } as never;
  const { pruneImagesSpy, removeImageSpy } = stubTriggerFlow({ running: true });
  vi.mocked(runHook).mockResolvedValue({
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    timedOut: false,
  });
  const verify = vi.spyOn(docker, 'verifySignaturePreUpdate').mockResolvedValue(undefined);
  const scan = vi.spyOn(docker, 'scanAndGatePostPull').mockResolvedValue(undefined);
  return { log, pruneImagesSpy, removeImageSpy, verify, scan };
}

function expectNoSideEffects(harness: ReturnType<typeof setUp>) {
  expect(runHook).not.toHaveBeenCalled();
  expect(harness.pruneImagesSpy).not.toHaveBeenCalled();
  expect(harness.removeImageSpy).not.toHaveBeenCalled();
  expect(backupStore.insertBackup).not.toHaveBeenCalled();
  expect(backupStore.pruneOldBackups).not.toHaveBeenCalled();
  expect(docker.stopContainer).not.toHaveBeenCalled();
  expect(docker.createContainer).not.toHaveBeenCalled();
  expect(auditActions().filter((action) => action.startsWith('hook-pre'))).toEqual([]);
}

beforeEach(() => {
  vi.stubEnv('DD_HOOKS_ENABLED', 'true');
  vi.stubEnv('DD_HOOKS_ALLOW_IMAGE_LABELS', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('docker dry run', () => {
  test('pulls and gates the candidate without the hook, backup or prune', async () => {
    const harness = setUp();

    await docker.trigger(createTriggerContainer({ labels: HOOK_LABELS }));

    expect(docker.pullImage).toHaveBeenCalledTimes(1);
    expect(harness.verify).toHaveBeenCalledTimes(1);
    expect(harness.scan).toHaveBeenCalledTimes(1);
    expectNoSideEffects(harness);
    expect(harness.log.info).toHaveBeenCalledWith(SKIP_MESSAGE);
    expect(auditActions()).toContain('hook-configured');
  });

  test('a real update still runs the hook, backup and prune behind the gate', async () => {
    const harness = setUp({ dryrun: false });

    await docker.trigger(createTriggerContainer({ labels: HOOK_LABELS }));

    expect(runHook).toHaveBeenCalledTimes(2);
    expect(harness.pruneImagesSpy).toHaveBeenCalledTimes(1);
    expect(backupStore.insertBackup).toHaveBeenCalledTimes(1);
    expect(backupStore.pruneOldBackups).toHaveBeenCalledTimes(1);
    expect(harness.scan.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(runHook).mock.invocationCallOrder[0],
    );
    expect(harness.log.info).not.toHaveBeenCalledWith(SKIP_MESSAGE);
  });

  test('keeps the backup rows when the gate refuses the candidate', async () => {
    const harness = setUp();
    harness.scan.mockRejectedValue(new Error('blocked by scan'));

    await expect(docker.trigger(createTriggerContainer({ labels: HOOK_LABELS }))).rejects.toThrow(
      'blocked by scan',
    );

    expectNoSideEffects(harness);
  });

  test.each([
    [
      'a self-update',
      { image: { name: 'drydock', registry: { name: 'hub' }, tag: { value: '1' } } },
    ],
    [
      'an infrastructure update',
      { labels: { ...HOOK_LABELS, 'dd.update.mode': 'infrastructure' } },
    ],
  ])('does not run the pre-update hook for %s', async (_name, overrides) => {
    const harness = setUp();

    await docker.trigger(createTriggerContainer({ labels: HOOK_LABELS, ...overrides }));

    expect(docker.pullImage).toHaveBeenCalledTimes(1);
    expect(harness.scan).toHaveBeenCalledTimes(1);
    expectNoSideEffects(harness);
    expect(harness.log.info).toHaveBeenCalledWith(SKIP_MESSAGE);
  });

  test.each([
    [true, 0],
    [false, 1],
  ])('dryrun %s aborts a running rollback monitor %i times', async (dryrun, aborts) => {
    setUp({ dryrun });
    const container = createTriggerContainer();
    const controller = new AbortController();
    const abort = vi.spyOn(controller, 'abort');
    registerRollbackMonitor(container, controller);

    await docker.trigger(container);

    expect(abort).toHaveBeenCalledTimes(aborts);
    cancelRollbackMonitor(container);
  });
});
