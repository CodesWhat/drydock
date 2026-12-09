// Mutation-testing follow-ups for Docker.ts: the thin adapters that hand watcher state to the
// event, inspect-update and label helpers.
const adapterMocks = vi.hoisted(() => ({
  scheduleDockerEventsReconnect: vi.fn(),
  updateContainerFromInspect: vi.fn(),
  applyEffectiveDockerConfigFromLabels: vi.fn(),
}));
vi.mock('../../../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../configuration/index.js')>()),
}));
vi.mock('dockerode');
vi.mock('node-cron');
vi.mock('../../../util/debounce.js');
vi.mock('../../../event');
vi.mock('../../../store/container');
vi.mock('../../../model/container');
vi.mock('../../../prometheus/watcher');
vi.mock('../../../registry/index.js');
vi.mock('../../../tag');
vi.mock('../../../util/parse-image-name.js');
vi.mock('node:fs');
vi.mock('axios');
vi.mock('./maintenance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./maintenance.js')>()),
  isInMaintenanceWindow: vi.fn(() => true),
  getNextMaintenanceWindow: vi.fn(() => undefined),
  hasNarrowMinuteField: vi.fn(() => false),
}));
vi.mock('./docker-events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./docker-events.js')>()),
  scheduleDockerEventsReconnect: adapterMocks.scheduleDockerEventsReconnect,
}));
vi.mock('./container-event-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-event-update.js')>()),
  updateContainerFromInspect: adapterMocks.updateContainerFromInspect,
}));
vi.mock('./container-init.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-init.js')>()),
  applyEffectiveDockerConfigFromLabels: adapterMocks.applyEffectiveDockerConfigFromLabels,
}));

import {
  createMockLog,
  setupDockerWatcherContainerSuite,
} from './Docker.containers.test.helpers.js';

describe('Docker watcher mutation follow-ups: adapters', () => {
  let docker;
  let storeContainer;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
  });

  beforeEach(async () => {
    storeContainer = await import('../../../store/container.js');
    adapterMocks.scheduleDockerEventsReconnect.mockClear();
    adapterMocks.updateContainerFromInspect.mockClear();
    adapterMocks.applyEffectiveDockerConfigFromLabels.mockClear();
    await docker.register('watcher', 'docker', 'test', {});
  });

  describe('scheduleDockerEventsReconnect', () => {
    test('the cleanup callback keeps the event stream alive unless told to destroy it', () => {
      docker.scheduleDockerEventsReconnect('stream closed');
      const dependencies = adapterMocks.scheduleDockerEventsReconnect.mock.calls[0][1];
      const stream = { on: vi.fn(), removeAllListeners: vi.fn(), destroy: vi.fn() };
      docker.dockerEventsStream = stream;

      dependencies.cleanupDockerEventsStream();

      expect(stream.removeAllListeners).toHaveBeenCalled();
      expect(stream.destroy).not.toHaveBeenCalled();
    });

    test('the cleanup callback destroys the stream when asked to', () => {
      docker.scheduleDockerEventsReconnect('stream closed');
      const dependencies = adapterMocks.scheduleDockerEventsReconnect.mock.calls[0][1];
      const stream = { on: vi.fn(), removeAllListeners: vi.fn(), destroy: vi.fn() };
      docker.dockerEventsStream = stream;

      dependencies.cleanupDockerEventsStream(true);

      expect(stream.destroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('processDockerEventPayload', () => {
    test('treats an unparseable payload as final unless told it may be partial', async () => {
      docker.log = createMockLog();

      await expect(docker.processDockerEventPayload('{"Type":"container')).resolves.toBe(true);
      await expect(docker.processDockerEventPayload('{"Type":"container', true)).resolves.toBe(
        false,
      );
    });
  });

  describe('updateContainerFromInspect', () => {
    const container = { id: 'abc', name: 'web' };
    const inspect = { Id: 'abc', State: { Status: 'running' } };
    const context = { origin: 'event' };

    function setup() {
      const childLog = createMockLog();
      docker.log = { ...createMockLog(), child: vi.fn(() => childLog) };
      docker.updateContainerFromInspect(container, inspect, context);
      const dependencies = adapterMocks.updateContainerFromInspect.mock.calls[0][2];
      return { childLog, dependencies };
    }

    test('scopes its logger to the container', () => {
      setup();

      expect(docker.log.child).toHaveBeenCalledWith({ container: 'test_container' });
    });

    test('logs through the container logger', () => {
      const { childLog, dependencies } = setup();

      dependencies.logInfo('renamed');

      expect(childLog.info).toHaveBeenCalledWith('renamed');
    });

    test('writes label-derived patches to the declared layer', () => {
      const { dependencies } = setup();

      dependencies.updateContainer('abc', { displayName: 'Web' });

      expect(storeContainer.updateContainerFields).toHaveBeenCalledWith(
        'abc',
        { displayName: 'Web' },
        context,
        { labelOwned: 'declared' },
      );
    });

    test('re-derives label fields with the watcher configuration and imgset lookup', () => {
      const { childLog, dependencies } = setup();
      docker.getMatchingImgsetConfiguration = vi.fn().mockReturnValue({ name: 'set' });

      dependencies.applyDerivedLabelFieldsToContainer(container, { 'dd.group': 'g' });

      const args = adapterMocks.applyEffectiveDockerConfigFromLabels.mock.calls[0];
      expect(args[0]).toBe(container);
      expect(args[1]).toEqual({ 'dd.group': 'g' });
      expect(args[2]).toBe(docker.configuration);
      expect(args[3]({ path: 'nginx' })).toEqual({ name: 'set' });
      expect(docker.getMatchingImgsetConfiguration).toHaveBeenCalledWith({ path: 'nginx' });
      expect(args[4]).toEqual({ logger: childLog, containerName: 'test_container' });
    });
  });
});
