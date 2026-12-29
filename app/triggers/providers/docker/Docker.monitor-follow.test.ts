import { createMockLog, docker, registerCommonDockerBeforeEach } from './Docker.test.helpers.js';

registerCommonDockerBeforeEach();

describe('a monitored borrower recreated to follow its owner', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each(['succeeds', 'fails'])(
    'is not rolled back for the stop of a recreate that %s',
    async (outcome) => {
      vi.useFakeTimers();
      // The shared trigger helpers stub the monitor out; this one needs the real thing.
      const { startHealthMonitor } =
        await vi.importActual<typeof import('./HealthMonitor.js')>('./HealthMonitor.js');
      const inspect = (Id: string, Name: string, HostConfig = {}) => ({
        Id,
        Name,
        State: { Running: true },
        RestartCount: 0,
        HostConfig,
      });
      const specs = new Map([
        ['a-new', inspect('a-new', '/a')],
        ['b-old', inspect('b-old', '/b', { VolumesFrom: ['a-old'] })],
      ]);
      const getContainer = vi.fn((id: string) => ({
        inspect: async () => structuredClone(specs.get(id === 'a' ? 'a-new' : id)),
      }));
      const dockerApi = {
        getContainer,
        listContainers: async () => [...specs.keys()].map((Id) => ({ Id })),
      };
      const log = createMockLog('info', 'warn', 'debug', 'error');
      // The post-start watch of the recreated container has nothing to add here.
      docker.postStartLivenessGraceMs = 0;
      let finishRecreate = () => {};
      const recreateHeld = new Promise<void>((resolve) => {
        finishRecreate = resolve;
      });
      vi.spyOn(docker, 'recreateSharedNamespaceDependent').mockImplementation(async () => {
        specs.get('b-old')!.State.Running = false;
        await recreateHeld;
        if (outcome === 'fails') {
          specs.get('b-old')!.State.Running = true;
          throw new Error('create refused');
        }
        specs.delete('b-old');
        specs.set('b-new', inspect('b-new', '/b'));
        return { id: 'b-new' };
      });
      const controller = startHealthMonitor({
        dockerApi,
        container: {
          name: 'b',
          watcher: 'local',
          labels: {},
          image: { registry: { name: 'hub' }, tag: { value: '1.0.0' } },
        },
        containerId: 'b-old',
        containerName: 'b',
        backupImageTag: '2.0.0',
        backupScope: { containerName: 'b' } as never,
        window: 10_000,
        interval: 1_000,
        mode: 'liveness',
        triggerInstance: docker,
        log,
      });

      const recreating = docker.recreateSharedNamespaceDependents(
        dockerApi,
        'a-old',
        'a',
        createMockLog('info', 'warn', 'debug'),
      );
      // The monitor polls while the old container is stopped.
      await vi.advanceTimersByTimeAsync(2_000);
      finishRecreate();
      await vi.advanceTimersByTimeAsync(5_000);
      await recreating;
      expect(log.warn).not.toHaveBeenCalled();
      getContainer.mockClear();
      if (outcome === 'fails') {
        // Left down, it is acted on as usual.
        specs.get('b-old')!.State.Running = false;
      }
      await vi.advanceTimersByTimeAsync(1_000);
      controller.abort();

      expect(getContainer.mock.calls[0]).toEqual([outcome === 'fails' ? 'b-old' : 'b-new']);
      const failed = 'Container b exited — initiating automatic rollback';
      if (outcome === 'fails') {
        expect(log.warn).toHaveBeenCalledWith(failed);
      } else {
        expect(log.warn).not.toHaveBeenCalled();
      }
    },
  );
  test('is watched under its new id', async () => {
    vi.useFakeTimers();
    // The shared trigger helpers stub the monitor out; this one needs the real thing.
    const { startHealthMonitor } =
      await vi.importActual<typeof import('./HealthMonitor.js')>('./HealthMonitor.js');
    const inspect = (Id: string, Name: string, HostConfig = {}) => ({
      Id,
      Name,
      State: { Running: false, Health: { Status: 'healthy' } },
      HostConfig,
    });
    const specs = new Map([
      ['a-new', inspect('a-new', '/a')],
      ['b-old', inspect('b-old', '/b', { NetworkMode: 'container:a-old' })],
    ]);
    const getContainer = vi.fn((id: string) => ({
      inspect: async () => specs.get(id === 'a' ? 'a-new' : id),
    }));
    const dockerApi = {
      getContainer,
      listContainers: async () => [...specs.keys()].map((Id) => ({ Id })),
    };
    vi.spyOn(docker, 'recreateSharedNamespaceDependent').mockImplementation(async () => {
      specs.delete('b-old');
      specs.set('b-new', inspect('b-new', '/b'));
      return { id: 'b-new' };
    });
    const controller = startHealthMonitor({
      dockerApi,
      container: {
        name: 'b',
        watcher: 'local',
        labels: {},
        image: { registry: { name: 'hub' }, tag: { value: '1.0.0' } },
      },
      containerId: 'b-old',
      containerName: 'b',
      backupImageTag: '2.0.0',
      backupScope: { containerName: 'b' } as never,
      window: 10_000,
      interval: 1_000,
      triggerInstance: docker,
      log: createMockLog('info', 'warn', 'debug', 'error'),
    });

    await docker.recreateSharedNamespaceDependents(
      dockerApi,
      'a-old',
      'a',
      createMockLog('info', 'warn', 'debug'),
    );
    getContainer.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();

    expect(getContainer.mock.calls).toEqual([['b-new']]);
  });
});
