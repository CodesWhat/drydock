import * as event from '../../event/index.js';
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

vi.mock('node-cron');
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
  (notificationHistoryStore.resetForTesting as any)();
  resetNotificationSkips();
});

import { getNotificationSkipsSnapshot } from '../notification-skips.js';

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const inFlight = (trigger: any) => trigger.inFlightOnceNotificationKeys.size;

describe('notification history guards', () => {
  test('a missing, numeric or empty container id is never looked up or recorded', () => {
    const trigger = createTrigger('slack');
    for (const target of [undefined, { id: 5 }, { id: '' }, {}] as any[]) {
      expect(trigger.hasAlreadyNotifiedForResult(target, 'update-available')).toBe(false);
      trigger.recordNotifiedForResult(target, 'update-available');
    }
    expect(notificationHistoryStore.getLastNotifiedHash).not.toHaveBeenCalled();
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('records a notification against the trigger and the result hash', () => {
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    trigger.recordNotifiedForResult(container, 'update-available');
    expect(notificationHistoryStore.recordNotification).toHaveBeenCalledWith(
      trigger.getId(),
      'c1',
      'update-available',
      JSON.stringify(container.result),
    );
    expect(trigger.hasAlreadyNotifiedForResult(container, 'update-available')).toBe(true);
    expect(
      trigger.hasAlreadyNotifiedForResult(
        createContainer('c1', { result: { tag: '3.0' } }),
        'update-available',
      ),
    ).toBe(false);
  });

  test('an unrecorded hash never counts as notified, even when the new hash is undefined', () => {
    const trigger = createTrigger('slack');
    vi.mocked(notificationHistoryStore.computeResultHash).mockReturnValueOnce(undefined as any);
    expect(trigger.hasAlreadyNotifiedForResult(createContainer('c1'), 'update-available')).toBe(
      false,
    );
  });
});

describe('once reservation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('reserving without once, or without a usable id, hands back true and stores nothing', () => {
    const noOnce = createTrigger('slack', 'simple', { once: false });
    expect(noOnce.reserveOnceNotificationSlot(createContainer('c1'), 'update-available')).toBe(
      true,
    );
    expect(inFlight(noOnce)).toBe(0);

    const trigger = createTrigger('slack');
    for (const target of [undefined, { id: 5 }, { id: '' }] as any[]) {
      expect(trigger.reserveOnceNotificationSlot(target, 'update-available')).toBe(true);
    }
    expect(inFlight(trigger)).toBe(0);
  });

  test('a reservation is exclusive until released with its own token', () => {
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    const token = trigger.reserveOnceNotificationSlot(container, 'update-available');
    expect(typeof token).toBe('symbol');
    expect(inFlight(trigger)).toBe(1);
    expect([...trigger.inFlightOnceNotificationKeys.keys()]).toEqual([
      `${trigger.getId()}::c1::update-available::${JSON.stringify(container.result)}`,
    ]);

    expect(trigger.reserveOnceNotificationSlot(container, 'update-available')).toBe(false);
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { reason: 'once-already-sent', detail: 'in flight', containerId: 'c1' },
    ]);

    trigger.releaseOnceNotificationSlot(container, 'update-available', Symbol('someone else'));
    expect(inFlight(trigger)).toBe(1);
    trigger.releaseOnceNotificationSlot(container, 'update-available', token);
    expect(inFlight(trigger)).toBe(0);
  });

  test('an already notified result is turned away and recorded', () => {
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    trigger.recordNotifiedForResult(container, 'update-available');
    expect(trigger.reserveOnceNotificationSlot(container, 'update-available')).toBe(false);
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { reason: 'once-already-sent', containerId: 'c1' },
    ]);
    expect(getNotificationSkipsSnapshot()[0].detail).toBeUndefined();
  });

  test('release does nothing under once=false, without an id, or for a missing container', () => {
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    const token = trigger.reserveOnceNotificationSlot(container, 'update-available');
    trigger.configuration.once = false;
    trigger.releaseOnceNotificationSlot(container, 'update-available', token);
    expect(inFlight(trigger)).toBe(1);
    trigger.configuration.once = true;
    for (const target of [undefined, { id: 5 }, { id: '' }] as any[]) {
      expect(() =>
        trigger.releaseOnceNotificationSlot(target, 'update-available', token),
      ).not.toThrow();
    }
    expect(inFlight(trigger)).toBe(1);
    trigger.releaseOnceNotificationSlot(container, 'update-available', token);
    expect(inFlight(trigger)).toBe(0);
  });

  test('a hung reservation expires after four handler timeouts and warns', () => {
    vi.useFakeTimers();
    const trigger = createTrigger('slack');
    trigger.reserveOnceNotificationSlot(createContainer('c1'), 'update-available');
    vi.advanceTimersByTime(119_999);
    expect(inFlight(trigger)).toBe(1);
    vi.advanceTimersByTime(1);
    expect(inFlight(trigger)).toBe(0);
    expect(trigger.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('was never released after 120000ms; releasing it'),
    );
  });

  test('an expiry timer of a released reservation neither throws nor evicts a newer one', () => {
    vi.useFakeTimers();
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    const first = trigger.reserveOnceNotificationSlot(container, 'update-available');
    trigger.inFlightOnceNotificationKeys.clear();
    expect(() => vi.advanceTimersByTime(130_000)).not.toThrow();
    expect(trigger.log.warn).not.toHaveBeenCalled();
    expect(first).toBeTruthy();

    const second = trigger.reserveOnceNotificationSlot(container, 'update-available');
    expect(second).toBeTruthy();
    expect(inFlight(trigger)).toBe(1);
  });
});

describe('seeding notification history from the store', () => {
  test('does nothing under once=false', () => {
    const trigger = createTrigger('slack', 'simple', { once: false });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    trigger.seedNotificationHistoryFromStore();
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('seeds only containers with an update and a usable id, and never overwrites history', () => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest' });
    const existing = createContainer('has-history');
    notificationHistoryStore.recordNotification(
      trigger.getId(),
      'has-history',
      'update-available',
      'old-hash',
      '2025-01-01T00:00:00.000Z',
    );
    vi.mocked(notificationHistoryStore.recordNotification).mockClear();
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('fresh', { updateDetectedAt: '2026-02-02T00:00:00.000Z' }),
      existing,
      createContainer('no-update', { updateAvailable: false }),
      createContainer('', {}),
      { ...createContainer('x'), id: 7 },
    ]);

    trigger.seedNotificationHistoryFromStore();

    const calls = vi.mocked(notificationHistoryStore.recordNotification).mock.calls;
    expect(calls).toEqual(
      [
        [trigger.getId(), 'fresh', 'update-available', '{"tag":"2.0"}', '2026-02-02T00:00:00.000Z'],
        [
          trigger.getId(),
          'fresh',
          'security-alert-digest',
          '{"tag":"2.0"}',
          '2026-02-02T00:00:00.000Z',
        ],
        [trigger.getId(), 'has-history', 'security-alert-digest', '{"tag":"2.0"}', undefined],
      ].map((call, index) =>
        index === 2 ? [call[0], call[1], call[2], call[3], expect.any(String)] : call,
      ),
    );
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Seeded notification history with 3 pre-existing update-available entries',
    );
  });

  test('reports a single seeded entry in the singular', () => {
    const trigger = createTrigger('slack');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('only')]);
    trigger.seedNotificationHistoryFromStore();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Seeded notification history with 1 pre-existing update-available entry',
    );
  });

  test('stays quiet when there is nothing to seed', () => {
    const trigger = createTrigger('slack');
    trigger.seedNotificationHistoryFromStore();
    expect(trigger.log.debug).not.toHaveBeenCalled();
  });
});

describe('seeding the recently-applied set from persisted operations', () => {
  const operation = (container: unknown, containerName: string) => ({ container, containerName });

  test('seeds id and name keys, skips unusable operations, and counts them', () => {
    const trigger = createTrigger('slack');
    vi.mocked(updateOperationStore.listRecentSucceededOperations).mockReturnValue([
      operation({ id: 'i1', name: 'n1', watcher: 'w' }, 'n1'),
      operation(undefined, ''),
      operation(undefined, 'only-a-name'),
      operation({ id: 'i3', name: 'n3', watcher: '' }, 'n3'),
      operation({ id: '', name: 'n4', watcher: 'w' }, 'n4'),
      operation({ id: 'i5', name: 'n5', watcher: 'w', agent: 'edge' }, 'n5'),
    ] as any);

    trigger.seedRecentApplicationSuppressionFromStore();

    expect([...trigger.recentlyAppliedContainerKeys.keys()]).toEqual([
      'i1',
      'w_n1',
      'only-a-name',
      'i3',
      'w_n4',
      'i5',
      'edge::w_n5',
    ]);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Seeded recently-applied suppression set with 5 persisted succeeded operations (restart-amnesia guard #408)',
    );
  });

  test('uses the singular for one operation and logs nothing for none', () => {
    const trigger = createTrigger('slack');
    trigger.seedRecentApplicationSuppressionFromStore();
    expect(trigger.log.debug).not.toHaveBeenCalled();

    vi.mocked(updateOperationStore.listRecentSucceededOperations).mockReturnValue([
      operation({ id: 'i1', name: 'n1', watcher: 'w' }, 'n1'),
    ] as any);
    trigger.seedRecentApplicationSuppressionFromStore();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Seeded recently-applied suppression set with 1 persisted succeeded operation (restart-amnesia guard #408)',
    );
  });

  test('asks for operations inside the 60 minute window', () => {
    const trigger = createTrigger('slack');
    trigger.seedRecentApplicationSuppressionFromStore();
    expect(updateOperationStore.listRecentSucceededOperations).toHaveBeenCalledWith(3_600_000);
  });
});

describe('recently-applied expiry and lifting', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('keeps a key at exactly 60 minutes and drops it a millisecond later', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const trigger = createTrigger('slack');
    trigger.recentlyAppliedContainerKeys.set('k', Date.now());
    vi.setSystemTime(new Date('2026-01-01T01:00:00.000Z'));
    trigger.pruneExpiredRecentApplicationKeys();
    expect(trigger.recentlyAppliedContainerKeys.has('k')).toBe(true);
    vi.setSystemTime(new Date('2026-01-01T01:00:00.001Z'));
    trigger.pruneExpiredRecentApplicationKeys();
    expect(trigger.recentlyAppliedContainerKeys.has('k')).toBe(false);
  });

  test('lifting clears whichever of the id and name keys is present and says so', () => {
    const trigger = createTrigger('slack');
    const container = createContainer('i1', { name: 'n1', watcher: 'w1' });

    trigger.recentlyAppliedContainerKeys.set('w1_n1', Date.now());
    trigger.liftSuppressionIfConfirmed(container, 'ctx');
    expect(trigger.recentlyAppliedContainerKeys.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledTimes(1);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Cleared name-key w1_n1 from recently-applied suppression set (ctx)',
    );

    trigger.log.debug.mockClear();
    trigger.recentlyAppliedContainerKeys.set('i1', Date.now());
    trigger.liftSuppressionIfConfirmed(container, 'ctx');
    expect(trigger.log.debug).toHaveBeenCalledTimes(1);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Cleared i1 from recently-applied suppression set (ctx)',
    );
  });

  test('lifting without a name key, or when the name key is the id key, logs once', () => {
    const trigger = createTrigger('slack');
    trigger.recentlyAppliedContainerKeys.set('i1', Date.now());
    trigger.liftSuppressionIfConfirmed({ id: 'i1', name: 'n1', watcher: '' } as any, 'ctx');
    expect(trigger.log.debug).toHaveBeenCalledTimes(1);

    trigger.log.debug.mockClear();
    trigger.liftSuppressionIfConfirmed({ id: 'nothing', name: 'n9', watcher: '' } as any, 'ctx');
    expect(trigger.log.debug).not.toHaveBeenCalled();

    trigger.recentlyAppliedContainerKeys.set('w1_n1', Date.now());
    trigger.liftSuppressionIfConfirmed({ id: '', name: 'n1', watcher: 'w1' } as any, 'ctx');
    expect(trigger.log.debug).toHaveBeenCalledTimes(1);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Cleared w1_n1 from recently-applied suppression set (ctx)',
    );
  });

  test('each report path lifts with its own context', async () => {
    const simple = createTrigger('slack');
    simple.recentlyAppliedContainerKeys.set('c1', Date.now());
    simple.shouldHandleSimpleContainerReport(
      report(createContainer('c1', { updateAvailable: false })),
    );
    expect(simple.log.debug).toHaveBeenCalledWith(
      'Cleared c1 from recently-applied suppression set (update confirmed)',
    );

    const viaHandler = createTrigger('slack');
    viaHandler.recentlyAppliedContainerKeys.set('c1', Date.now());
    await viaHandler.handleContainerReport(
      report(createContainer('c1', { updateAvailable: false })),
    );
    expect(viaHandler.log.debug).toHaveBeenCalledWith(
      'Cleared c1 from recently-applied suppression set (update confirmed)',
    );

    const batch = createTrigger('slack', 'batch');
    batch.recentlyAppliedContainerKeys.set('c1', Date.now());
    await batch.handleContainerReports([report(createContainer('c1', { updateAvailable: false }))]);
    expect(batch.log.debug).toHaveBeenCalledWith(
      'Cleared c1 from recently-applied suppression set (batch update confirmed)',
    );

    const digest = createTrigger('slack', 'digest');
    digest.recentlyAppliedContainerKeys.set('c1', Date.now());
    await digest.handleContainerReportDigest(
      report(createContainer('c1', { updateAvailable: false })),
    );
    expect(digest.log.debug).toHaveBeenCalledWith(
      'Cleared c1 from recently-applied suppression set (digest update confirmed)',
    );
  });

  test('each report path suppresses with its own context', async () => {
    const simple = createTrigger('slack');
    simple.recentlyAppliedContainerKeys.set('c1', Date.now());
    expect(simple.shouldHandleSimpleContainerReport(report(createContainer('c1')))).toBe(false);
    expect(simple.log.debug).toHaveBeenCalledWith(
      'Suppressing update-available for c1: update just applied, waiting for watcher confirmation',
    );

    const digest = createTrigger('slack', 'digest');
    digest.recentlyAppliedContainerKeys.set('c1', Date.now());
    expect(digest.shouldHandleDigestContainerReport(report(createContainer('c1')))).toBe(false);
    expect(digest.log.debug).toHaveBeenCalledWith(
      'Suppressing digest buffer for c1: update just applied, waiting for watcher confirmation',
    );

    const batch = createTrigger('slack', 'batch');
    batch.recentlyAppliedContainerKeys.set('c1', Date.now());
    expect(batch.shouldHandleBatchContainerReport(report(createContainer('c1')))).toBe(false);
    expect(batch.log.debug).toHaveBeenCalledWith(
      'Suppressing batch update-available for c1: update just applied, waiting for watcher confirmation',
    );
  });
});

describe('maturity-cleared handler', () => {
  const maturity = (container: any) => ({ container, clearedAt: 'now' }) as any;

  test('once=false never skips on history, once=true does', async () => {
    const container = createContainer('c1');
    const loose = createTrigger('slack', 'simple', { once: false });
    const sendLoose = vi.spyOn(loose, 'trigger').mockResolvedValue(undefined);
    loose.recordNotifiedForResult(container, 'update-available');
    await loose.handleMaturityGateClearedEvent(maturity(container));
    await flush();
    expect(sendLoose).toHaveBeenCalledTimes(1);

    const strict = createTrigger('slack');
    const sendStrict = vi.spyOn(strict, 'trigger').mockResolvedValue(undefined);
    strict.recordNotifiedForResult(container, 'update-available');
    await strict.handleMaturityGateClearedEvent(maturity(container));
    await flush();
    expect(sendStrict).not.toHaveBeenCalled();
    expect(getNotificationSkipsSnapshot()).toMatchObject([{ reason: 'once-already-sent' }]);
  });

  test('a container already reserved or notified for maturity-cleared is not dispatched twice', async () => {
    const trigger = createTrigger('slack');
    const send = vi.spyOn(trigger, 'trigger').mockReturnValue(new Promise(() => undefined));
    await trigger.handleMaturityGateClearedEvent(maturity(createContainer('c1')));
    await trigger.handleMaturityGateClearedEvent(maturity(createContainer('c1')));
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Skipping maturity-cleared notification for test_app-c1 (already notified or in flight)',
    );
  });

  test('without a container nothing is reserved or sent', async () => {
    const trigger = createTrigger('slack');
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await expect(
      trigger.handleMaturityGateClearedEvent({ container: undefined, clearedAt: 'now' } as any),
    ).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(inFlight(trigger)).toBe(0);
  });

  test('the reservation is held while the send is pending and freed once it settles', async () => {
    const trigger = createTrigger('slack');
    let resolveSend: (() => void) | undefined;
    vi.spyOn(trigger, 'trigger').mockReturnValue(
      new Promise<void>((resolve) => {
        resolveSend = resolve;
      }),
    );
    const container = createContainer('c1');
    await trigger.handleMaturityGateClearedEvent(maturity(container));
    await flush();
    expect(inFlight(trigger)).toBe(1);
    resolveSend?.();
    await flush();
    expect(inFlight(trigger)).toBe(0);
    expect(notificationHistoryStore.recordNotification).toHaveBeenCalledWith(
      trigger.getId(),
      'c1',
      'maturity-cleared',
      expect.any(String),
    );
    expect(notificationHistoryStore.recordNotification).toHaveBeenCalledWith(
      trigger.getId(),
      'c1',
      'update-available',
      expect.any(String),
    );
  });

  test('a failed send frees the reservation and records nothing', async () => {
    const trigger = createTrigger('slack');
    vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('down'));
    await trigger.handleMaturityGateClearedEvent(maturity(createContainer('c1')));
    await flush();
    expect(inFlight(trigger)).toBe(0);
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('a dispatch that sends nothing frees the reservation straight away', async () => {
    const trigger = createTrigger('slack', 'simple', { threshold: 'major-only' });
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleMaturityGateClearedEvent(maturity(createContainer('c1')));
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(inFlight(trigger)).toBe(0);
  });

  test('a batched send frees the reservation on success and on failure', async () => {
    vi.useFakeTimers();
    try {
      const trigger = createTrigger('slack', 'batch');
      const send = vi
        .spyOn(trigger, 'triggerBatch')
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValue(undefined);
      await trigger.handleMaturityGateClearedEvent(maturity(createContainer('c1')));
      expect(inFlight(trigger)).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(send).toHaveBeenCalledTimes(1);
      expect(inFlight(trigger)).toBe(0);
      expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
      expect(trigger.eventBatchReservationTokens.size).toBe(0);

      await trigger.handleMaturityGateClearedEvent(maturity(createContainer('c1')));
      await vi.advanceTimersByTimeAsync(250);
      expect(send).toHaveBeenCalledTimes(2);
      expect(inFlight(trigger)).toBe(0);
      expect(notificationHistoryStore.recordNotification).toHaveBeenCalledWith(
        trigger.getId(),
        'c1',
        'maturity-cleared',
        expect.any(String),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test('another rule batched for the same container leaves the maturity reservation alone', async () => {
    vi.useFakeTimers();
    try {
      const trigger = createTrigger('slack', 'batch');
      vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      const container = createContainer('c1');
      await trigger.handleContainerUpdateFailedEvent({
        containerName: container.name,
        container,
        error: 'x',
      });
      await trigger.handleMaturityGateClearedEvent(maturity(container));
      expect(trigger.eventBatchReservationTokens.size).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(inFlight(trigger)).toBe(0);
      expect(trigger.eventBatchReservationTokens.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('delivery bookkeeping only applies to maturity-cleared reservations', () => {
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    const token = trigger.reserveOnceNotificationSlot(container, 'maturity-cleared');

    trigger.releaseEventDeliveryReservation('update-failed', container, token);
    expect(inFlight(trigger)).toBe(1);

    trigger.recordEventDeliverySuccess('update-failed', container, token);
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
    expect(inFlight(trigger)).toBe(1);

    trigger.releaseEventDeliveryReservation('maturity-cleared', container, token);
    expect(inFlight(trigger)).toBe(0);
  });
});

describe('simple report handling around the global update mode', () => {
  test('a blocked global mode returns before any reservation, counter or send', async () => {
    mockGetUpdateMode.mockReturnValue('manual');
    const trigger = createTrigger('command');
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerReport(report(createContainer('c1')));
    expect(send).not.toHaveBeenCalled();
    expect(mockTriggerInc).not.toHaveBeenCalled();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Global update mode does not allow automatic actions => ignore',
    );
  });

  test('the action step checks the mode on its own', async () => {
    mockGetUpdateMode.mockReturnValue('manual');
    const trigger = createTrigger('command');
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const logContainer = trigger.log;
    await trigger.runUpdateAvailableSimpleTrigger(createContainer('c1'), logContainer);
    expect(send).not.toHaveBeenCalled();
    expect(logContainer.debug).toHaveBeenCalledWith('Run');
    expect(logContainer.debug).toHaveBeenCalledWith(
      'Global update mode does not allow automatic actions => ignore',
    );
  });

  test('the already-notified debug line only claims it when everything lines up', async () => {
    const container = createContainer('c1');
    const trigger = createTrigger('slack');
    trigger.recordNotifiedForResult(container, 'update-available');
    await trigger.handleContainerReport(report(container));
    expect(trigger.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('(once=true, updateAvailable=true, alreadyNotified=true)'),
    );

    const loose = createTrigger('slack', 'simple', { once: false });
    loose.recordNotifiedForResult(container, 'update-available');
    loose.shouldHandleSimpleContainerReport = () => false;
    await loose.handleContainerReport(report(container));
    expect(loose.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('(once=false, updateAvailable=true, alreadyNotified=false)'),
    );

    const gone = createTrigger('slack');
    gone.recordNotifiedForResult(container, 'update-available');
    gone.shouldHandleSimpleContainerReport = () => false;
    await gone.handleContainerReport(report({ ...container, updateAvailable: false }));
    expect(gone.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('updateAvailable=false, alreadyNotified=false)'),
    );
  });

  test('an identical send failure is warned once and then suppressed', async () => {
    const trigger = createTrigger('slack');
    vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('smtp down'));
    await trigger.handleContainerReport(report(createContainer('c1')));
    await trigger.handleContainerReport(report(createContainer('c1')));
    expect(trigger.log.warn).toHaveBeenCalledTimes(1);
    expect(trigger.log.warn).toHaveBeenCalledWith('Error (smtp down)');
    expect(trigger.log.debug).toHaveBeenCalledWith('Suppressed repeated error (smtp down)');
  });

  test('notification results are only remembered when resolution is on and the send returned one', async () => {
    const container = createContainer('c1');
    const off = createTrigger('slack');
    vi.spyOn(off, 'trigger').mockResolvedValue({ id: 'm1' });
    await off.handleContainerReport(report(container));
    expect(off.notificationResults.size).toBe(0);

    const on = createTrigger('slack', 'simple', { resolvenotifications: true });
    const send = vi.spyOn(on, 'trigger').mockResolvedValue(undefined);
    await on.handleContainerReport(report(container));
    expect(on.notificationResults.size).toBe(0);

    send.mockResolvedValue({ id: 'm1' });
    await on.handleContainerReport(report(createContainer('c2')));
    expect(on.notificationResults.get('c2')).toEqual({ id: 'm1' });
  });
});
