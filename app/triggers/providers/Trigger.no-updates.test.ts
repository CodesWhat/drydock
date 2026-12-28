import * as event from '../../event/index.js';
import * as storeContainer from '../../store/container.js';
import * as notificationStore from '../../store/notification.js';
import * as notificationHistoryStore from '../../store/notification-history.js';
import * as updateOperationStore from '../../store/update-operation.js';
import { resetNotificationSkips } from '../notification-skips.js';
import Trigger from './Trigger.js';

const mockGetUpdateMode = vi.hoisted(() => vi.fn(() => 'auto' as const));
const mockRegistryGetState = vi.hoisted(() =>
  vi.fn(() => ({
    watcher: {} as Record<string, unknown>,
    trigger: {} as Record<string, unknown>,
    registry: {},
    authentication: {},
    agent: {},
  })),
);
const mockTriggerInc = vi.hoisted(() => vi.fn());

vi.mock('node-cron');
vi.mock('../../log');
vi.mock('../../event');
vi.mock('../../registry/index.js', () => ({
  getState: (...args: any[]) => mockRegistryGetState(...(args as [])),
}));
vi.mock('../../agent/manager.js', () => ({
  getAgents: vi.fn(() => []),
}));
vi.mock('../../store/audit.js', () => ({
  insertAudit: vi.fn(),
}));
vi.mock('../../store/settings.js', () => ({
  getUpdateMode: mockGetUpdateMode,
}));
vi.mock('../../store/notification.js', () => ({
  isTriggerEnabledForRule: vi.fn(() => true),
  getNotificationTemplate: vi.fn(() => undefined),
  getTriggerDispatchDecisionForRule: vi.fn(() => ({
    enabled: true,
    reason: 'matched-allow-list',
  })),
}));
vi.mock('../../store/container.js', () => ({
  getContainers: vi.fn(() => []),
  getContainersRaw: vi.fn(() => []),
  cloneContainer: vi.fn((container) => structuredClone(container)),
}));
vi.mock('../../store/notification-history.js', () => ({
  createCollections: vi.fn(),
  computeResultHash: vi.fn((container) => JSON.stringify(container?.result ?? {})),
  recordNotification: vi.fn(),
  getLastNotifiedHash: vi.fn(),
  clearNotificationsForContainer: vi.fn(),
  clearNotificationsForTrigger: vi.fn(),
  clearNotificationsForContainerAndEvent: vi.fn(),
  resetForTesting: vi.fn(),
}));
vi.mock('../../store/notification-outbox.js', () => ({
  enqueueOutboxEntry: vi.fn(),
}));
vi.mock('../../prometheus/trigger', () => ({
  getTriggerCounter: () => ({ inc: mockTriggerInc }),
}));
vi.mock('../../prometheus/watcher.js', () => ({
  init: vi.fn(),
  getWatchContainerGauge: vi.fn(),
  getMaintenanceSkipCounter: vi.fn(() => ({ labels: vi.fn(() => ({ inc: vi.fn() })) })),
  getMaintenanceDeferredUpdateCounter: vi.fn(() => ({ labels: vi.fn(() => ({ inc: vi.fn() })) })),
  getLoggerInitFailureCounter: vi.fn(),
}));
vi.mock('../../store/update-operation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/update-operation.js')>();
  return { ...actual, listRecentSucceededOperations: vi.fn(() => []) };
});

function createContainer(name: string, extra: Record<string, unknown> = {}) {
  return {
    id: `id-${name}`,
    name,
    watcher: 'local',
    image: { name: 'library/app' },
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
    ...extra,
  } as any;
}

function withUpdate(name: string, semverDiff: string, extra: Record<string, unknown> = {}) {
  return createContainer(name, {
    updateAvailable: true,
    result: { tag: '2.0' },
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff },
    ...extra,
  });
}

function snapshot(containers: any[], name = 'local') {
  return { watcher: { type: 'docker', name }, containers } as any;
}

function makeLog() {
  const logger: any = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  logger.child = vi.fn(() => logger);
  return logger;
}

function createTrigger(type: string, configuration: Record<string, unknown> = {}) {
  const created = new Trigger() as any;
  created.type = type;
  created.name = 'ops';
  created.log = makeLog();
  created.configuration = {
    threshold: 'all',
    once: true,
    mode: 'simple',
    auto: true,
    order: 100,
    ...configuration,
  };
  return created;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockRegistryGetState.mockReturnValue({
    watcher: {},
    trigger: {},
    registry: {},
    authentication: {},
    agent: {},
  });
  vi.mocked(storeContainer.getContainers).mockReturnValue([]);
  vi.mocked(storeContainer.getContainersRaw).mockReturnValue([]);
  vi.mocked(storeContainer.cloneContainer).mockImplementation((c: any) => structuredClone(c));
  vi.mocked(event.getHandlerTimeoutMs).mockReturnValue(30_000);
  vi.mocked(notificationStore.isTriggerEnabledForRule).mockReturnValue(true);
  vi.mocked(notificationStore.getNotificationTemplate).mockReturnValue(undefined);
  vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
    enabled: true,
    reason: 'matched-allow-list',
  } as any);
  vi.mocked(updateOperationStore.listRecentSucceededOperations).mockReturnValue([]);
  mockGetUpdateMode.mockReturnValue('auto');
  vi.mocked(notificationHistoryStore.getLastNotifiedHash).mockReturnValue(undefined);
  resetNotificationSkips();
});

describe('noupdates registration', () => {
  test('a trigger that does not opt in never subscribes to watcher cycles', async () => {
    const trigger = createTrigger('slack');
    await trigger.init();
    expect(event.registerWatcherSnapshot).not.toHaveBeenCalled();
  });

  test('noupdates=false never subscribes either', async () => {
    const trigger = createTrigger('slack', { noupdates: false });
    await trigger.init();
    expect(event.registerWatcherSnapshot).not.toHaveBeenCalled();
  });

  test('an opted-in notification trigger subscribes once and unsubscribes on deregister', async () => {
    const unregister = vi.fn();
    vi.mocked(event.registerWatcherSnapshot).mockReturnValue(unregister);
    const trigger = createTrigger('slack', { noupdates: true });
    await trigger.init();
    expect(event.registerWatcherSnapshot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(event.registerWatcherSnapshot).mock.calls[0][1]).toMatchObject({
      id: trigger.getId(),
    });
    await trigger.deregisterComponent();
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  test('auto=none leaves the heartbeat unregistered with the rest of auto dispatch', async () => {
    const trigger = createTrigger('slack', { noupdates: true, auto: 'none' });
    await trigger.init();
    expect(event.registerWatcherSnapshot).not.toHaveBeenCalled();
  });

  test('action triggers never subscribe', async () => {
    const trigger = createTrigger('docker', { noupdates: true });
    await trigger.init();
    expect(event.registerWatcherSnapshot).not.toHaveBeenCalled();
  });

  test('the handler is the one the subscription runs', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.init();
    const handler = vi.mocked(event.registerWatcherSnapshot).mock.calls[0][0];
    await handler(snapshot([createContainer('a')]));
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('noupdates configuration', () => {
  test('is accepted on notification triggers and stays unset by default', () => {
    const trigger = createTrigger('slack');
    expect(trigger.validateConfiguration({}).noupdates).toBeUndefined();
    expect(
      trigger.validateConfiguration({
        noupdates: true,
        noupdatestitle: 'T ${watcher}',
        noupdatesbody: 'B ${count}',
      }),
    ).toMatchObject({
      noupdates: true,
      noupdatestitle: 'T ${watcher}',
      noupdatesbody: 'B ${count}',
    });
  });

  test('is rejected on action triggers', () => {
    const trigger = createTrigger('docker');
    expect(() => trigger.validateConfiguration({ noupdates: true })).toThrow(/noupdates/);
    expect(() => trigger.validateConfiguration({ noupdatestitle: 'x' })).toThrow(/noupdatestitle/);
    expect(() => trigger.validateConfiguration({ noupdatesbody: 'x' })).toThrow(/noupdatesbody/);
  });
});

describe('noupdates heartbeat', () => {
  test('sends one message with the default title and body when nothing has an update', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(
      snapshot([createContainer('a'), createContainer('b')]),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({
      title: 'Drydock: no updates (local)',
      body: 'Checked 2 containers on local, no updates found.',
    });
    expect(mockTriggerInc).toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }));
  });

  test('a second cycle sends a second message, one per cycle', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(snapshot([createContainer('a')]));
    await trigger.handleNoUpdatesWatcherCycle(snapshot([createContainer('a')]));
    expect(send).toHaveBeenCalledTimes(2);
  });

  test('stays silent when a container has an update', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(
      snapshot([createContainer('a'), withUpdate('b', 'minor')]),
    );
    expect(send).not.toHaveBeenCalled();
  });

  test('the normal update notification still goes out and the heartbeat does not follow it', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const simple = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const batch = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const updated = withUpdate('b', 'minor');
    await trigger.handleContainerReport({ container: updated, changed: true });
    await trigger.handleNoUpdatesWatcherCycle(snapshot([createContainer('a'), updated]));
    expect(simple).toHaveBeenCalledTimes(1);
    expect(batch).not.toHaveBeenCalled();
  });

  test('stays silent while an already-notified update (once) is still pending', async () => {
    const trigger = createTrigger('slack', { noupdates: true, once: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    vi.mocked(notificationHistoryStore.getLastNotifiedHash).mockReturnValue(
      JSON.stringify({ tag: '2.0' }),
    );
    await trigger.handleNoUpdatesWatcherCycle(snapshot([withUpdate('b', 'minor')]));
    expect(send).not.toHaveBeenCalled();
  });

  test('an errored cycle sends nothing', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(
      snapshot([
        createContainer('a'),
        createContainer('b', { error: { message: 'registry down' } }),
      ]),
    );
    expect(send).not.toHaveBeenCalled();
  });

  test('respects the threshold: updates below it do not block the heartbeat', async () => {
    const trigger = createTrigger('slack', { noupdates: true, threshold: 'patch' });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(snapshot([withUpdate('a', 'minor')]));
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('respects the threshold: an update at or above it blocks the heartbeat', async () => {
    const trigger = createTrigger('slack', { noupdates: true, threshold: 'minor' });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(snapshot([withUpdate('a', 'minor')]));
    expect(send).not.toHaveBeenCalled();
  });

  test('respects include scoping: an update on a container this trigger is not included for is ignored', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(
      snapshot([
        createContainer('a', { notificationTriggerInclude: 'slack.ops' }),
        withUpdate('b', 'minor', { notificationTriggerInclude: 'discord.other' }),
      ]),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toMatchObject({
      body: 'Checked 1 containers on local, no updates found.',
    });
  });

  test('respects exclude scoping: an excluded container with an error does not suppress the heartbeat', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(
      snapshot([
        createContainer('a'),
        createContainer('b', {
          error: { message: 'boom' },
          notificationTriggerExclude: 'slack.ops',
        }),
      ]),
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('respects include scoping: an included update blocks the heartbeat', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(
      snapshot([withUpdate('b', 'minor', { notificationTriggerInclude: 'slack.ops' })]),
    );
    expect(send).not.toHaveBeenCalled();
  });

  test('stays silent when the update-available rule routes away from this trigger', async () => {
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: false,
      reason: 'excluded-from-allow-list',
    } as any);
    const trigger = createTrigger('slack', { noupdates: true });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(snapshot([createContainer('a')]));
    expect(send).not.toHaveBeenCalled();
  });

  test('renders overridden title and body templates with watcher, type and count', async () => {
    const trigger = createTrigger('slack', {
      noupdates: true,
      noupdatestitle: 'All quiet on ${watcher} (${type})',
      noupdatesbody: '${count} checked',
    });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleNoUpdatesWatcherCycle(snapshot([createContainer('a')], 'edge'));
    expect(send.mock.calls[0][1]).toEqual({
      title: 'All quiet on edge (docker)',
      body: '1 checked',
    });
  });

  test('a failed send is logged and counted but never rejects', async () => {
    const trigger = createTrigger('slack', { noupdates: true });
    vi.spyOn(trigger, 'triggerBatch').mockRejectedValue(new Error('webhook down'));
    await expect(
      trigger.handleNoUpdatesWatcherCycle(snapshot([createContainer('a')])),
    ).resolves.toBeUndefined();
    expect(mockTriggerInc).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
    expect(trigger.log.warn).toHaveBeenCalledWith(expect.stringContaining('webhook down'));
  });
});
