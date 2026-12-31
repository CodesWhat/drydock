import cron from 'node-cron';
import * as event from '../../event/index.js';
import * as auditStore from '../../store/audit.js';
import * as storeContainer from '../../store/container.js';
import * as notificationStore from '../../store/notification.js';
import * as notificationHistoryStore from '../../store/notification-history.js';
import * as updateOperationStore from '../../store/update-operation.js';
import { resetNotificationSkips } from '../notification-skips.js';
import Trigger from './Trigger.js';

const mockGetUpdateMode = vi.hoisted(() => vi.fn(() => 'auto' as const));
const mockGetAgents = vi.hoisted(() => vi.fn((): unknown[] => []));
const mockRegistryGetState = vi.hoisted(() =>
  vi.fn(() => ({
    watcher: {} as Record<string, unknown>,
    trigger: {} as Record<string, unknown>,
    registry: {},
    authentication: {},
    agent: {},
  })),
);
const mockDeferredInc = vi.hoisted(() => vi.fn());
const mockTriggerInc = vi.hoisted(() => vi.fn());
const mockDeferredLabels = vi.hoisted(() => vi.fn());

const mockEnqueueUpdates = vi.hoisted(() => vi.fn());
const mockEnqueueUpdate = vi.hoisted(() => vi.fn());
const mockDispatchAccepted = vi.hoisted(() => vi.fn());
const mockIsModeRejection = vi.hoisted(() => vi.fn());
const mockSelectActionTrigger = vi.hoisted(() => vi.fn());
const actionPolicyOriginal = vi.hoisted(() => ({ select: undefined as any }));

vi.mock('node-cron');
vi.mock('../../updates/request-update.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../updates/request-update.js')>();
  return {
    ...original,
    enqueueContainerUpdates: mockEnqueueUpdates,
    enqueueContainerUpdate: mockEnqueueUpdate,
    dispatchAccepted: mockDispatchAccepted,
    isUpdateModeAdmissionRejection: mockIsModeRejection,
  };
});
vi.mock('../../model/action-policy.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../model/action-policy.js')>();
  actionPolicyOriginal.select = original.selectActionTrigger;
  return { ...original, selectActionTrigger: (...args: any[]) => mockSelectActionTrigger(...args) };
});
vi.mock('../../log');
vi.mock('../../event');
vi.mock('../../registry/index.js', () => ({
  getState: (...args: any[]) => mockRegistryGetState(...(args as [])),
}));
vi.mock('../../agent/manager.js', () => ({
  getAgents: mockGetAgents,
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
vi.mock('../../store/notification-history.js', () => {
  const byKey = new Map<string, string>();
  const key = (t: string, c: string, k: string) => `${t}::${c}::${k}`;
  return {
    createCollections: vi.fn(),
    computeResultHash: vi.fn((container) => JSON.stringify(container?.result ?? {})),
    recordNotification: vi.fn((triggerId, containerId, eventKind, resultHash) => {
      byKey.set(key(triggerId, containerId, eventKind), resultHash);
    }),
    getLastNotifiedHash: vi.fn((triggerId, containerId, eventKind) =>
      byKey.get(key(triggerId, containerId, eventKind)),
    ),
    clearNotificationsForContainer: vi.fn(),
    clearNotificationsForTrigger: vi.fn(),
    clearNotificationsForContainerAndEvent: vi.fn(),
    resetForTesting: vi.fn(() => byKey.clear()),
  };
});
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
  getMaintenanceDeferredUpdateCounter: vi.fn(() => ({ labels: mockDeferredLabels })),
  getLoggerInitFailureCounter: vi.fn(),
}));
vi.mock('../../store/update-operation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/update-operation.js')>();
  return { ...actual, listRecentSucceededOperations: vi.fn(() => []) };
});

function createContainer(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `app-${id}`,
    watcher: 'test',
    image: { name: 'library/app' },
    result: { tag: '2.0' },
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'minor' },
    ...extra,
  } as any;
}

function report(container: any) {
  return { changed: true, container } as any;
}

function makeLog() {
  const logger: any = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger.child = vi.fn(() => logger);
  return logger;
}

function createTrigger(
  type: string,
  mode: string = 'simple',
  configuration: Record<string, unknown> = {},
) {
  const created = new Trigger() as any;
  created.type = type;
  created.name = 'ops';
  created.log = makeLog();
  created.configuration = {
    threshold: 'all',
    once: true,
    mode,
    auto: true,
    order: 100,
    simpletitle: 'T ${container.name}',
    simplebody: 'B ${container.name}',
    batchtitle: '${containers.length} updates',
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
  mockGetAgents.mockReturnValue([]);
  mockDeferredLabels.mockReturnValue({ inc: mockDeferredInc });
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
  mockSelectActionTrigger.mockImplementation((...args: any[]) =>
    actionPolicyOriginal.select(...args),
  );
  mockEnqueueUpdates.mockResolvedValue({ accepted: [], rejected: [] });
  mockIsModeRejection.mockReturnValue(false);
  (notificationHistoryStore.resetForTesting as any)();
  resetNotificationSkips();
});

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const watcherState = (watchers: Record<string, unknown>) => {
  mockRegistryGetState.mockReturnValue({
    watcher: watchers,
    trigger: {},
    registry: {},
    authentication: {},
    agent: {},
  });
};

const closedWatcher = (extra: Record<string, unknown> = {}) => ({
  type: 'docker',
  name: 'test',
  configuration: {},
  isMaintenanceWindowOpen: () => false,
  queueMaintenanceWindowWatch: vi.fn(),
  ...extra,
});

const heldByGroup = (id: string, extra: Record<string, unknown> = {}) =>
  createContainer(id, {
    groupPolicy: {
      id: 'p1',
      group: 'payments',
      revision: 1,
      updatePolicy: {},
      actions: { updateMode: 'manual' },
    },
    ...extra,
  });

describe('maintenance window gate', () => {
  test('a security fast lane, a missing watcher or a watcher without the hook never defers', () => {
    const trigger = createTrigger('docker');
    watcherState({ 'docker.test': closedWatcher() });
    expect(
      trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1', { securityFastLane: {} })),
    ).toBe(false);
    expect(
      trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1', { watcher: 'elsewhere' })),
    ).toBe(false);
    watcherState({ 'docker.test': { type: 'docker', name: 'test' } });
    expect(trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1'))).toBe(false);
    watcherState({ 'docker.test': closedWatcher({ isMaintenanceWindowOpen: () => true }) });
    expect(trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1'))).toBe(false);
    expect(mockDeferredLabels).not.toHaveBeenCalled();
  });

  test('a closed window defers, counts the deferral and queues the catch-up scan under install scope', () => {
    const trigger = createTrigger('docker');
    const watcher = closedWatcher();
    watcherState({ 'docker.test': watcher });
    expect(trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1'))).toBe(true);
    expect(watcher.queueMaintenanceWindowWatch).toHaveBeenCalledTimes(1);
    expect(mockDeferredLabels).toHaveBeenCalledWith({ type: 'docker', name: 'test' });
    expect(mockDeferredInc).toHaveBeenCalledTimes(1);
  });

  test('scan scope and a torn-down watcher leave the catch-up queue alone but still count', () => {
    const trigger = createTrigger('docker');
    const scan = closedWatcher({ configuration: { maintenancewindowscope: 'scan' } });
    watcherState({ 'docker.test': scan });
    expect(trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1'))).toBe(true);
    expect(scan.queueMaintenanceWindowWatch).not.toHaveBeenCalled();

    const gone = closedWatcher({ isWatcherDeregistered: true });
    watcherState({ 'docker.test': gone });
    expect(trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1'))).toBe(true);
    expect(gone.queueMaintenanceWindowWatch).not.toHaveBeenCalled();

    const noQueue = closedWatcher({ queueMaintenanceWindowWatch: undefined });
    watcherState({ 'docker.test': noQueue });
    expect(trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1'))).toBe(true);
    expect(mockDeferredInc).toHaveBeenCalledTimes(3);
  });

  test('counting is skipped when no deferred-update counter exists', async () => {
    const trigger = createTrigger('docker');
    const prometheus = await import('../../prometheus/watcher.js');
    vi.mocked(prometheus.getMaintenanceDeferredUpdateCounter).mockReturnValueOnce(undefined as any);
    watcherState({ 'docker.test': closedWatcher() });
    expect(trigger.deferAutoUpdateForMaintenanceWindow(createContainer('c1'))).toBe(true);
    expect(mockDeferredInc).not.toHaveBeenCalled();
  });

  test('a command action is held back by the window when a maturity event arrives', async () => {
    const trigger = createTrigger('command');
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    watcherState({ 'docker.test': closedWatcher() });
    expect(
      await trigger.dispatchContainerForEvent('maturity-cleared', createContainer('c1'), {}),
    ).toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Outside maintenance window, deferring maturity-cleared action until the window opens',
    );
    expect(
      await trigger.dispatchContainerForEvent('update-failed', createContainer('c1'), {}),
    ).toBe(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      await createTrigger('slack').dispatchContainerForEvent(
        'maturity-cleared',
        createContainer('c1'),
        {},
      ),
    ).toBe(true);
  });
});

describe('maintenance window dependency cascade', () => {
  const api = (extra: Record<string, unknown> = {}) =>
    createContainer('api', {
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
      ...extra,
    });
  const db = (extra: Record<string, unknown> = {}) =>
    createContainer('db', { name: 'db', ...extra });

  test('window-deferred containers are returned by business key, ids may be missing', () => {
    const trigger = createTrigger('docker');
    const named = { name: 'solo', watcher: 'test' } as any;
    const other = { name: 'other', watcher: 'test' } as any;
    trigger.deferAutoUpdateForMaintenanceWindow = (c: any) => c.name === 'solo';
    expect([...trigger.collectMaintenanceWindowDeferredIds([named, other])]).toEqual(['test_solo']);
  });

  test('a dependent of a window-deferred upstream is deferred, counted and logged', () => {
    const trigger = createTrigger('docker');
    watcherState({ 'docker.test': closedWatcher() });
    trigger.deferAutoUpdateForMaintenanceWindow = (c: any) => c.id === 'db';
    const deferred = trigger.collectMaintenanceWindowDeferredIds([db(), api()]);
    expect([...deferred].sort()).toEqual(['api', 'db']);
    expect(mockDeferredLabels).toHaveBeenCalledTimes(1);
    expect(mockDeferredLabels).toHaveBeenCalledWith({ type: 'docker', name: 'test' });
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Outside maintenance window, deferring auto update for db until the window opens',
    );
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Deferring auto update for api because an upstream dependency is outside its maintenance window this cycle',
    );
  });

  test('log lines fall back to the full name for a container with no id', () => {
    const trigger = createTrigger('docker');
    watcherState({ 'docker.test': closedWatcher() });
    trigger.deferAutoUpdateForMaintenanceWindow = (c: any) => c.name === 'db';
    trigger.collectMaintenanceWindowDeferredIds([db(), api({ id: '', name: 'api' })]);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Outside maintenance window, deferring auto update for db until the window opens',
    );
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Deferring auto update for test_api because an upstream dependency is outside its maintenance window this cycle',
    );
    trigger.log.debug.mockClear();
    trigger.deferAutoUpdateForMaintenanceWindow = (c: any) => c.name === 'db';
    trigger.collectMaintenanceWindowDeferredIds([{ ...db(), id: '' }, api()]);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Outside maintenance window, deferring auto update for test_db until the window opens',
    );
  });

  test('a dependent of a group-held upstream is deferred without counting a window deferral', () => {
    const trigger = createTrigger('docker');
    const deferred = trigger.collectMaintenanceWindowDeferredIds(
      [api()],
      [heldByGroup('db', { name: 'db' })],
    );
    expect([...deferred]).toEqual(['api']);
    expect(mockDeferredLabels).not.toHaveBeenCalled();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Deferring auto update for test_api because an upstream dependency is held by its group policy this cycle',
    );
    expect(trigger.log.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('outside its maintenance window'),
    );
  });

  test('a group-held dependent that is not part of the batch is ignored', () => {
    const trigger = createTrigger('docker');
    const heldDb = heldByGroup('db', { name: 'db' });
    const heldApi = heldByGroup('api', {
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    });
    const deferred = trigger.collectMaintenanceWindowDeferredIds(
      [createContainer('free', { name: 'free' })],
      [heldDb, heldApi],
    );
    expect([...deferred]).toEqual([]);
  });

  test('an already deferred dependent is not walked twice', () => {
    const trigger = createTrigger('docker');
    watcherState({ 'docker.test': closedWatcher() });
    trigger.deferAutoUpdateForMaintenanceWindow = (c: any) => c.id === 'db' || c.id === 'api';
    trigger.collectMaintenanceWindowDeferredIds([db(), api()]);
    expect(mockDeferredLabels).toHaveBeenCalledTimes(0);
  });
});

describe('automatic batch dispatch', () => {
  const triggerOf = () => createTrigger('docker', 'batch');

  test('refuses to run outside the auto mode', async () => {
    mockGetUpdateMode.mockReturnValue('manual');
    const trigger = triggerOf();
    const result = await trigger.runAcceptedUpdateBatch([createContainer('c1')]);
    expect(result.dispatched).toBe(false);
    expect(result.deferredIds.size).toBe(0);
    expect(mockEnqueueUpdates).not.toHaveBeenCalled();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Global update mode does not allow automatic batch updates => ignore',
    );
  });

  test('enqueues the ready containers and dispatches what was accepted', async () => {
    const trigger = triggerOf();
    mockEnqueueUpdates.mockResolvedValue({ accepted: ['op1'], rejected: [] });
    const result = await trigger.runAcceptedUpdateBatch([createContainer('c1')]);
    expect(result.dispatched).toBe(true);
    expect(mockEnqueueUpdates).toHaveBeenCalledWith([expect.objectContaining({ id: 'c1' })], {
      trigger,
      source: 'automatic',
    });
    expect(mockDispatchAccepted).toHaveBeenCalledWith(['op1']);
  });

  test('a rejected container is logged and audited and nothing is dispatched', async () => {
    const trigger = triggerOf();
    const container = createContainer('c1');
    mockEnqueueUpdates.mockResolvedValue({
      accepted: [],
      rejected: [{ container, message: 'busy', statusCode: 409 }],
    });
    const result = await trigger.runAcceptedUpdateBatch([container]);
    expect(result.dispatched).toBe(true);
    expect(mockDispatchAccepted).not.toHaveBeenCalled();
    expect(trigger.log.debug).toHaveBeenCalledWith('Skipped batched auto update for c1 (busy)');
    expect(auditStore.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-update-blocked',
        details: 'admission-blocked: busy',
      }),
    );
  });

  test('a mode change during admission still dispatches the accepted prefix but reports not dispatched', async () => {
    const trigger = triggerOf();
    const container = createContainer('c1');
    mockIsModeRejection.mockReturnValue(true);
    mockEnqueueUpdates.mockResolvedValue({
      accepted: ['op1'],
      rejected: [{ container: createContainer('c2'), message: 'manual', statusCode: 409 }],
    });
    expect((await trigger.runAcceptedUpdateBatch([container])).dispatched).toBe(false);
    expect(mockDispatchAccepted).toHaveBeenCalledWith(['op1']);

    mockDispatchAccepted.mockClear();
    mockEnqueueUpdates.mockResolvedValue({
      accepted: [],
      rejected: [{ container, message: 'manual', statusCode: 409 }],
    });
    expect((await trigger.runAcceptedUpdateBatch([container])).dispatched).toBe(false);
    expect(mockDispatchAccepted).not.toHaveBeenCalled();
  });

  test('group-held containers are neither enqueued nor recorded as sent', async () => {
    const trigger = triggerOf();
    const held = heldByGroup('held');
    const free = createContainer('free');
    mockEnqueueUpdates.mockResolvedValue({ accepted: ['op1'], rejected: [] });
    const result = await trigger.runAcceptedUpdateBatch([held, free]);
    expect(mockEnqueueUpdates.mock.calls[0][0].map((c: any) => c.id)).toEqual(['free']);
    expect([...result.deferredIds]).toEqual(['held']);
  });

  test('window-deferred containers are not enqueued and nothing is enqueued when all are held', async () => {
    const trigger = triggerOf();
    watcherState({ 'docker.test': closedWatcher() });
    const result = await trigger.runAcceptedUpdateBatch([createContainer('c1')]);
    expect(mockEnqueueUpdates).not.toHaveBeenCalled();
    expect(result.dispatched).toBe(true);
    expect([...result.deferredIds]).toEqual(['c1']);
  });

  test('a non-action batch trigger with a closed window sends only the ready containers', async () => {
    const trigger = createTrigger('command', 'batch');
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    watcherState({ 'docker.test': closedWatcher() });
    await trigger.handleContainerReports([report(createContainer('c1'))]);
    expect(send).not.toHaveBeenCalled();
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('a digest of deferred containers remembers the watcher that held them', async () => {
    const trigger = createTrigger('command', 'digest');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    watcherState({ 'docker.test': closedWatcher() });
    await trigger.handleContainerReportDigest(report(createContainer('c1')));
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(send).not.toHaveBeenCalled();
    expect([...trigger.maintenanceWindowDeferredDigestWatchers]).toEqual(['docker.test']);
    expect(trigger.digestBuffer.size).toBe(1);
  });

  test('a deferred container with no watcher leaves no marker', () => {
    const trigger = createTrigger('command', 'digest');
    trigger.recordDigestMaintenanceWindowDeferrals(
      [{ id: 'c1', name: 'n', watcher: '' } as any, createContainer('c2')],
      new Set(['_n', 'c2']),
    );
    expect([...trigger.maintenanceWindowDeferredDigestWatchers]).toEqual(['docker.test']);
    trigger.recordDigestMaintenanceWindowDeferrals([createContainer('c3')], new Set());
    expect(trigger.maintenanceWindowDeferredDigestWatchers.size).toBe(1);
  });

  test('a window opening flushes the digest only for a watcher this trigger deferred', async () => {
    const trigger = createTrigger('command', 'digest');
    const flushSpy = vi.spyOn(trigger, 'flushDigestBuffer').mockResolvedValue(undefined);
    await trigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.test' });
    expect(flushSpy).not.toHaveBeenCalled();

    trigger.maintenanceWindowDeferredDigestWatchers.add('docker.test');
    trigger.isDigestFlushInProgress = true;
    await trigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.test' });
    expect(flushSpy).not.toHaveBeenCalled();
    expect(trigger.maintenanceWindowDeferredDigestWatchers.has('docker.test')).toBe(true);

    trigger.isDigestFlushInProgress = false;
    await trigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.test' });
    expect(flushSpy).toHaveBeenCalledWith({ eventKind: 'update-available-digest' });
    expect(trigger.maintenanceWindowDeferredDigestWatchers.has('docker.test')).toBe(false);
  });

  test('a failed flush on window open puts the marker back instead of throwing', async () => {
    const trigger = createTrigger('command', 'digest');
    vi.spyOn(trigger, 'flushDigestBuffer').mockRejectedValue(new Error('down'));
    trigger.maintenanceWindowDeferredDigestWatchers.add('docker.test');
    await expect(
      trigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.test' }),
    ).resolves.toBeUndefined();
    expect(trigger.maintenanceWindowDeferredDigestWatchers.has('docker.test')).toBe(true);
    expect(trigger.log.warn).toHaveBeenCalledWith(
      'Failed to flush the digest updates deferred for docker.test (down)',
    );
  });
});

describe('action policy dispatch winner', () => {
  test('notification and command triggers never consult the resolver', () => {
    expect(createTrigger('slack').isActionPolicyDispatchWinner(createContainer('c1'))).toBe(true);
    expect(createTrigger('command').isActionPolicyDispatchWinner(createContainer('c1'))).toBe(true);
    expect(mockSelectActionTrigger).not.toHaveBeenCalled();
  });

  test('an update action must win with an auto verdict', () => {
    const trigger = createTrigger('docker');
    const container = createContainer('c1');
    mockSelectActionTrigger.mockReturnValue({ triggerId: trigger.getId(), state: 'auto' });
    expect(trigger.isActionPolicyDispatchWinner(container)).toBe(true);
    expect(mockSelectActionTrigger).toHaveBeenCalledWith(
      expect.objectContaining({ [trigger.getId()]: trigger }),
      container,
      { requireAuto: true },
    );

    mockSelectActionTrigger.mockReturnValue({ triggerId: trigger.getId(), state: 'blocked' });
    expect(trigger.isActionPolicyDispatchWinner(container)).toBe(false);
    mockSelectActionTrigger.mockReturnValue({ triggerId: 'docker.other', state: 'auto' });
    expect(trigger.isActionPolicyDispatchWinner(container)).toBe(false);
    mockSelectActionTrigger.mockReturnValue(undefined);
    expect(trigger.isActionPolicyDispatchWinner(container)).toBe(false);
  });

  test('registered triggers compete with this one', () => {
    const trigger = createTrigger('docker');
    const rival = { type: 'docker', name: 'rival' };
    mockRegistryGetState.mockReturnValue({
      watcher: {},
      trigger: { 'docker.rival': rival },
      registry: {},
      authentication: {},
      agent: {},
    } as any);
    mockSelectActionTrigger.mockReturnValue(undefined);
    trigger.isActionPolicyDispatchWinner(createContainer('c1'));
    expect(mockSelectActionTrigger.mock.calls[0][0]).toEqual({
      'docker.rival': rival,
      [trigger.getId()]: trigger,
    });
  });
});

describe('init registrations', () => {
  const options = (trigger: any) => ({ id: trigger.getId(), order: 100 });

  test('a simple trigger registers the simple report handler and the lifecycle handlers', async () => {
    const trigger = createTrigger('slack', 'simple');
    await trigger.init();
    expect(event.registerContainerReport).toHaveBeenCalledTimes(1);
    expect(event.registerContainerReport).toHaveBeenCalledWith(
      expect.any(Function),
      options(trigger),
    );
    expect(event.registerContainerReports).not.toHaveBeenCalled();
    expect(event.registerMaintenanceWindowOpened).not.toHaveBeenCalled();
    expect(cron.schedule).not.toHaveBeenCalled();
    for (const register of [
      event.registerMaturityGateCleared,
      event.registerApprovalPendingNotification,
      event.registerContainerUpdateApplied,
      event.registerContainerUpdateFailed,
      event.registerSecurityAlert,
      event.registerSecurityScanCycleComplete,
      event.registerAgentConnected,
      event.registerAgentDisconnected,
      event.registerContainerHealthTransition,
      event.registerContainerStateAlert,
      event.registerContainerRolledBack,
      event.registerContainerRollbackFailed,
      event.registerAuthAbuse,
      event.registerContainerResourceThreshold,
      event.registerGpuThreshold,
      event.registerAgentVersionMismatch,
    ]) {
      expect(register).toHaveBeenCalledWith(expect.any(Function), options(trigger));
    }
    expect(trigger.log.info).toHaveBeenCalledWith(
      'Registering for auto execution (all watched containers)',
    );
  });

  test('a batch trigger registers the batch handler only', async () => {
    const trigger = createTrigger('slack', 'batch');
    await trigger.init();
    expect(event.registerContainerReports).toHaveBeenCalledWith(
      expect.any(Function),
      options(trigger),
    );
    expect(event.registerContainerReport).not.toHaveBeenCalled();
    expect(event.registerMaintenanceWindowOpened).not.toHaveBeenCalled();
  });

  test('a digest trigger registers the digest handler, the window hook and the cron', async () => {
    const trigger = createTrigger('slack', 'digest', { digestcron: '5 4 * * *' });
    await trigger.init();
    expect(event.registerContainerReport).toHaveBeenCalledWith(
      expect.any(Function),
      options(trigger),
    );
    expect(event.registerMaintenanceWindowOpened).toHaveBeenCalledWith(
      expect.any(Function),
      options(trigger),
    );
    expect(cron.schedule).toHaveBeenCalledWith('5 4 * * *', expect.any(Function));
    expect(event.registerContainerReports).not.toHaveBeenCalled();

    const fallback = createTrigger('slack', 'digest');
    await fallback.init();
    expect(cron.schedule).toHaveBeenLastCalledWith('0 8 * * *', expect.any(Function));
  });

  test('batch+digest registers both handlers', async () => {
    const trigger = createTrigger('slack', 'batch+digest');
    await trigger.init();
    expect(event.registerContainerReports).toHaveBeenCalledTimes(1);
    expect(event.registerContainerReport).toHaveBeenCalledTimes(1);
    expect(event.registerMaintenanceWindowOpened).toHaveBeenCalledTimes(1);
  });

  test.each(['oninclude', 'onauto'])(
    'auto=%s says only explicit includes are served',
    async (auto) => {
      const trigger = createTrigger('slack', 'simple', { auto });
      await trigger.init();
      expect(trigger.log.info).toHaveBeenCalledWith(
        'Registering for auto execution (only containers with explicit include labels)',
      );
    },
  );

  test('the migration warning is for action triggers on auto=oninclude only', async () => {
    const warnSpy = (t: any) =>
      vi.spyOn(t, 'warnOnincludeMigrationGap').mockImplementation(() => undefined);
    const command = createTrigger('command', 'simple', { auto: 'oninclude' });
    const commandWarn = warnSpy(command);
    await command.init();
    expect(commandWarn).toHaveBeenCalledTimes(1);

    const commandAll = createTrigger('command', 'simple', { auto: 'all' });
    const commandAllWarn = warnSpy(commandAll);
    await commandAll.init();
    expect(commandAllWarn).not.toHaveBeenCalled();

    const slack = createTrigger('slack', 'simple', { auto: 'oninclude' });
    const slackWarn = warnSpy(slack);
    await slack.init();
    expect(slackWarn).not.toHaveBeenCalled();
  });

  test('auto=none registers lifecycle handlers only, warning about inert labels for actions', async () => {
    const command = createTrigger('command', 'simple', { auto: false });
    const inert = vi.spyOn(command, 'warnInertAutoLabel').mockImplementation(() => undefined);
    await command.init();
    expect(event.registerContainerReport).not.toHaveBeenCalled();
    expect(event.registerMaturityGateCleared).not.toHaveBeenCalled();
    expect(event.registerApprovalPendingNotification).not.toHaveBeenCalled();
    expect(event.registerContainerUpdateApplied).toHaveBeenCalledTimes(1);
    expect(inert).toHaveBeenCalledTimes(1);
    expect(command.log.info).toHaveBeenCalledWith(
      'Registering for manual execution (lifecycle notifications still active)',
    );

    const slack = createTrigger('slack', 'simple', { auto: false });
    const slackInert = vi.spyOn(slack, 'warnInertAutoLabel').mockImplementation(() => undefined);
    await slack.init();
    expect(slackInert).not.toHaveBeenCalled();
  });

  test('resolution registers a second update-applied handler without ordering options', async () => {
    const trigger = createTrigger('slack', 'simple', { resolvenotifications: true });
    await trigger.init();
    expect(event.registerContainerUpdateApplied).toHaveBeenCalledTimes(2);
    expect(vi.mocked(event.registerContainerUpdateApplied).mock.calls[1]).toHaveLength(1);
  });

  test('the registered handlers delegate to the trigger', async () => {
    const trigger = createTrigger('slack', 'simple');
    const handled = vi.spyOn(trigger, 'handleContainerReport').mockResolvedValue(undefined);
    await trigger.init();
    const handler = vi.mocked(event.registerContainerReport).mock.calls[0][0] as any;
    await handler({ container: createContainer('c1') });
    expect(handled).toHaveBeenCalledTimes(1);
  });

  test('init warns about include gaps and inert auto labels using the stored containers', async () => {
    const include = createTrigger('command', 'simple', { auto: 'oninclude' });
    include.type = 'command';
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('c1', { actionTriggerInclude: include.getId() }),
    ]);
    await include.init();
    expect(include.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('AUTO=oninclude grants both manual and automatic execution'),
    );
    expect(include.log.warn).toHaveBeenCalledWith(expect.stringContaining('test_app-c1'));
    expect(include.log.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'The following containers match dd.action.include for this trigger but have no matching dd.action.auto label: test_app-c1. Switching this trigger to AUTO=onauto without first adding a dd.action.auto label to each would silently drop their automatic execution to manual-only. See the trigger AUTO migration checklist in the drydock triggers configuration docs before switching.',
      ),
    );

    const inert = createTrigger('command', 'simple', { auto: false });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('c2', { actionTriggerAuto: inert.getId() }),
    ]);
    await inert.init();
    expect(inert.log.warn).toHaveBeenCalledWith(
      'AUTO=none never registers automatic execution. The dd.action.auto label on the following containers is inert for this trigger and access stays capped at manual: test_app-c2.',
    );
  });

  test('deregistering resets the flush guard and releases pending reservations timers', async () => {
    vi.useFakeTimers();
    try {
      const trigger = createTrigger('slack', 'simple');
      await trigger.init();
      trigger.isDigestFlushInProgress = true;
      trigger.reserveOnceNotificationSlot(createContainer('c1'), 'update-available');
      expect(vi.getTimerCount()).toBe(1);
      await trigger.deregisterComponent();
      expect(trigger.isDigestFlushInProgress).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('configuration validation', () => {
  const validate = (configuration: Record<string, unknown>, type = 'slack') => {
    const trigger = createTrigger(type);
    trigger.getConfigurationSchema = () => trigger.joi.object().unknown(true);
    vi.mocked(cron.validate).mockReturnValue(true);
    return trigger.validateConfiguration(configuration);
  };

  test('a blank group is refused with the empty-string error', () => {
    expect(() => validate({ group: '   ' })).toThrow(/not allowed to be empty/);
  });

  test('every documented mode and security mode is accepted', () => {
    for (const mode of ['simple', 'batch', 'digest', 'batch+digest']) {
      expect(validate({ mode, securitymode: mode }).mode).toBe(mode);
    }
  });

  test('an invalid cron expression is refused with the dedicated message', () => {
    const trigger = createTrigger('slack');
    trigger.getConfigurationSchema = () => trigger.joi.object().unknown(true);
    vi.mocked(cron.validate).mockReturnValue(false);
    expect(() => trigger.validateConfiguration({ digestcron: 'nope' })).toThrow(
      'digestcron must be a valid cron expression',
    );
  });
});

describe('notification resolution', () => {
  test('dismisses the stored result for the container named by the payload', async () => {
    const trigger = createTrigger('slack');
    const dismiss = vi.spyOn(trigger, 'dismiss').mockResolvedValue(undefined);
    trigger.notificationResults.set('c1', { id: 'm1' });
    trigger.autoUpdateBlockedSeen.add('c1|admission-blocked');
    await trigger.handleContainerUpdateApplied({
      containerName: 'app-c1',
      container: createContainer('c1'),
    });
    expect(dismiss).toHaveBeenCalledWith('c1', { id: 'm1' });
    expect(trigger.notificationResults.size).toBe(0);
    expect(trigger.autoUpdateBlockedSeen.size).toBe(0);
  });

  test('looks the container up by name when the payload carries none, then falls back to the name', async () => {
    const trigger = createTrigger('slack');
    const dismiss = vi.spyOn(trigger, 'dismiss').mockResolvedValue(undefined);
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c9')]);
    trigger.notificationResults.set('c9', 'r9');
    await trigger.handleContainerUpdateApplied({ containerName: 'test_app-c9' });
    expect(dismiss).toHaveBeenCalledWith('c9', 'r9');

    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([]);
    trigger.notificationResults.set('lonely', 'r-lonely');
    await trigger.handleContainerUpdateApplied('lonely');
    expect(dismiss).toHaveBeenLastCalledWith('lonely', 'r-lonely');
  });

  test('does nothing without a usable container or a stored result', async () => {
    const trigger = createTrigger('slack');
    const dismiss = vi.spyOn(trigger, 'dismiss').mockResolvedValue(undefined);
    await trigger.handleContainerUpdateApplied({});
    await trigger.handleContainerUpdateApplied('unknown');
    expect(dismiss).not.toHaveBeenCalled();
  });

  test('a failed dismissal is logged and the stored result is still dropped', async () => {
    const trigger = createTrigger('slack');
    vi.spyOn(trigger, 'dismiss').mockRejectedValue(new Error('gone'));
    trigger.notificationResults.set('c1', 'r');
    await trigger.handleContainerUpdateApplied({
      containerName: 'app-c1',
      container: createContainer('c1'),
    });
    expect(trigger.log.warn).toHaveBeenCalledWith(
      'Error dismissing notification for container c1 (gone)',
    );
    expect(trigger.notificationResults.size).toBe(0);
  });
});
