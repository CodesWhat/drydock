import * as event from '../../event/index.js';
import * as auditStore from '../../store/audit.js';
import * as storeContainer from '../../store/container.js';
import * as notificationStore from '../../store/notification.js';
import * as notificationHistoryStore from '../../store/notification-history.js';
import * as updateOperationStore from '../../store/update-operation.js';
import { UpdateRequestError } from '../../updates/request-update.js';
import {
  getNotificationSkipsSnapshot,
  recordNotificationSkip,
  resetNotificationSkips,
} from '../notification-skips.js';
import Trigger from './Trigger.js';

const mockGetUpdateMode = vi.hoisted(() => vi.fn(() => 'auto' as string));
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

describe('update-applied digest buffer eviction order', () => {
  test('the reported name is only deleted when the id delete found nothing', async () => {
    const trigger = createTrigger('slack', 'digest');
    trigger.digestBuffer.set('cid', createContainer('x', { name: 'a', watcher: 'w1' }));
    trigger.digestBuffer.set('foo', createContainer('y', { name: 'zzz', watcher: 'w9' }));
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'foo',
      container: { id: 'cid', name: 'n', watcher: 'w' },
    });
    expect(trigger.digestBuffer.has('cid')).toBe(false);
    expect(trigger.digestBuffer.has('foo')).toBe(true);
  });

  test('the reported name is deleted for an agent-less container when the id missed', async () => {
    const trigger = createTrigger('slack', 'digest');
    trigger.digestBuffer.set('foo', createContainer('y', { name: 'zzz', watcher: 'w9' }));
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'foo',
      container: { id: 'cid', name: 'n', watcher: 'w' },
    });
    expect(trigger.digestBuffer.has('foo')).toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Evicted cid from digest buffer (update applied)',
    );
  });

  test('the full-name scan is skipped once the id delete evicted something', async () => {
    const trigger = createTrigger('slack', 'digest');
    trigger.digestBuffer.set('cid', createContainer('x', { name: 'web', watcher: 'w1' }));
    trigger.digestBuffer.set('other', createContainer('y', { name: 'web', watcher: 'w1' }));
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'w1_web',
      container: { id: 'cid', name: 'web', watcher: 'w1' },
    });
    expect(trigger.digestBuffer.has('cid')).toBe(false);
    expect(trigger.digestBuffer.has('other')).toBe(true);
  });
});

describe('recently-applied suppression logging', () => {
  test('logs the id key and the name key as they are added', async () => {
    const trigger = createTrigger('slack');
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'n1',
      container: { id: 'i1', name: 'n1', watcher: 'w1' },
    });
    expect(trigger.log.debug).toHaveBeenCalledWith('Added i1 to recently-applied suppression set');
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Added name-key w1_n1 to recently-applied suppression set',
    );
  });

  test('no name-key line is logged when the name key is the id key', async () => {
    const trigger = createTrigger('slack');
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'n1',
      container: { id: '', name: 'n1', watcher: 'w1' },
    });
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Added w1_n1 to recently-applied suppression set',
    );
    expect(trigger.log.debug).not.toHaveBeenCalledWith(expect.stringContaining('name-key'));
  });

  test('seeding from the store files only the id key for an operation without a container', () => {
    const trigger = createTrigger('slack');
    vi.mocked(updateOperationStore.listRecentSucceededOperations).mockReturnValue([
      { containerName: 'only-a-name' },
      { containerName: 'n1', container: { id: 'i1', name: 'n1', watcher: 'w1' } },
      { containerName: 'n2', container: { id: '', name: 'n2', watcher: 'w2' } },
    ] as any);
    trigger.seedRecentApplicationSuppressionFromStore();
    expect([...trigger.recentlyAppliedContainerKeys.keys()]).toEqual([
      'only-a-name',
      'i1',
      'w1_n1',
      'w2_n2',
    ]);
  });
});

describe('suppression lift', () => {
  test('a container with nothing in the set logs nothing and adds nothing', () => {
    const trigger = createTrigger('slack');
    trigger.liftSuppressionIfConfirmed({ id: 'zzz' }, 'ctx');
    trigger.liftSuppressionIfConfirmed({ id: 'a', name: 'n', watcher: 'w' }, 'ctx');
    expect(trigger.log.debug).not.toHaveBeenCalled();
    expect(trigger.recentlyAppliedContainerKeys.size).toBe(0);
  });

  test('a name key alone is cleared and reported as a name key only', () => {
    const trigger = createTrigger('slack');
    trigger.recentlyAppliedContainerKeys.set('w_n', Date.now());
    trigger.liftSuppressionIfConfirmed({ id: 'a', name: 'n', watcher: 'w' }, 'ctx');
    expect(trigger.recentlyAppliedContainerKeys.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledTimes(1);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Cleared name-key w_n from recently-applied suppression set (ctx)',
    );
  });
});

describe('skip bookkeeping keyed on a usable container id', () => {
  test('clearSkip ignores an id that is not a non-empty string', () => {
    const slack = createTrigger('slack');
    const triggerId = slack.getId();
    recordNotificationSkip(triggerId, 'undefined', 'rule-disabled');
    recordNotificationSkip(triggerId, '5', 'rule-disabled');
    recordNotificationSkip(triggerId, '', 'rule-disabled');
    slack.clearSkip({});
    slack.clearSkip({ id: 5 });
    slack.clearSkip({ id: '' });
    expect(getNotificationSkipsSnapshot()).toHaveLength(3);
    slack.clearSkip({ id: '5' });
    expect(getNotificationSkipsSnapshot()).toHaveLength(2);
  });

  test('history helpers tolerate a missing container and skip a non-string id', () => {
    const trigger = createTrigger('slack');
    expect(trigger.hasAlreadyNotifiedForResult(undefined, 'update-available')).toBe(false);
    expect(trigger.hasAlreadyNotifiedForResult({ id: 5 }, 'update-available')).toBe(false);
    expect(notificationHistoryStore.getLastNotifiedHash).not.toHaveBeenCalled();

    expect(() => trigger.recordNotifiedForResult(undefined, 'update-available')).not.toThrow();
    trigger.recordNotifiedForResult({ id: 5 }, 'update-available');
    trigger.recordNotifiedForResult({ id: '' }, 'update-available');
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('reserving a slot is a permissive no-op without a usable id and never throws', () => {
    const trigger = createTrigger('slack');
    expect(trigger.reserveOnceNotificationSlot(undefined, 'update-available')).toBe(true);
    expect(trigger.reserveOnceNotificationSlot({ id: 5 }, 'update-available')).toBe(true);
    expect(trigger.reserveOnceNotificationSlot({ id: '' }, 'update-available')).toBe(true);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
  });

  test('releasing a slot returns before hashing when there is no usable id', () => {
    const trigger = createTrigger('slack');
    trigger.releaseOnceNotificationSlot({}, 'update-available', true);
    trigger.releaseOnceNotificationSlot({ id: 5 }, 'update-available', true);
    trigger.releaseOnceNotificationSlot(undefined, 'update-available', true);
    expect(notificationHistoryStore.computeResultHash).not.toHaveBeenCalled();
  });

  test('seeding history from the store skips containers without a string id', () => {
    const trigger = createTrigger('slack');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('', { id: 5 }),
      createContainer('', { id: undefined }),
      createContainer('', { id: '' }),
      createContainer('good'),
    ]);
    trigger.seedNotificationHistoryFromStore();
    expect(notificationHistoryStore.recordNotification).toHaveBeenCalledTimes(1);
    expect(notificationHistoryStore.recordNotification).toHaveBeenCalledWith(
      trigger.getId(),
      'good',
      'update-available',
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('event batch reservation tokens', () => {
  test('only a real token is stashed for the flush that consumes it', () => {
    const trigger = createTrigger('slack', 'batch');
    trigger.eventBatchDispatcher.queue = vi.fn();
    const container = createContainer('c1');
    trigger.queueEventBatchDispatch('maturity-cleared', container);
    expect(trigger.eventBatchReservationTokens.size).toBe(0);
    const token = Symbol('token');
    trigger.queueEventBatchDispatch('maturity-cleared', container, token);
    expect(trigger.eventBatchReservationTokens.get('c1')).toBe(token);
    expect(trigger.eventBatchDispatcher.queue).toHaveBeenCalledTimes(2);
  });

  test('a missing token is never handed to the slot release', () => {
    const trigger = createTrigger('slack');
    const release = vi.spyOn(trigger, 'releaseOnceNotificationSlot');
    const container = createContainer('c1');
    trigger.recordEventDeliverySuccess('maturity-cleared', container, undefined);
    trigger.releaseEventDeliveryReservation('maturity-cleared', container, undefined);
    expect(release).not.toHaveBeenCalled();

    const token = Symbol('token');
    trigger.recordEventDeliverySuccess('maturity-cleared', container, token);
    trigger.releaseEventDeliveryReservation('maturity-cleared', container, token);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledWith(container, 'maturity-cleared', token);
  });
});

describe('security digest messages', () => {
  test('evicting past the per-cycle cap warns with the evicted key and the cap', () => {
    const trigger = createTrigger('slack');
    trigger.securityDigestCycleMaxEntries = 1;
    const entry = (containerName: string) => ({
      containerName,
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });
    trigger.bufferSecurityDigestEntry('cyc', 'k1', entry('a'));
    expect(trigger.log.warn).not.toHaveBeenCalled();
    trigger.bufferSecurityDigestEntry('cyc', 'k2', entry('b'));
    expect(trigger.log.warn).toHaveBeenCalledWith(
      'Evicted oldest security digest entry cyc/k1 after reaching the 1-entry cycle limit',
    );
  });

  test('buffering an alert logs the cycle and the buffer size', async () => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest' });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    await trigger.handleSecurityAlertEvent({ containerName: 'c1', cycleId: 'cycle-1' });
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Buffered security alert for test_app-c1 in cycle cycle-1 (cycle buffer size: 1)',
    );
  });

  test('an unset security mode normalizes to simple', () => {
    expect((Trigger as any).normalizeSecurityMode(undefined)).toBe('simple');
    expect((Trigger as any).normalizeSecurityMode('DIGEST')).toBe('digest');
  });

  test('each severity bucket counts only the rows whose top severity it is', async () => {
    const trigger = createTrigger('slack', 'simple', {
      securitymode: 'digest',
      securitydigestbody:
        'C${scan.criticalCount} H${scan.highCount} M${scan.mediumCount} L${scan.lowCount} U${scan.unknownCount} A${scan.alertCount}',
    });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const rows: Array<[string, number, number, number, number, number]> = [
      ['A', 1, 0, 0, 0, 0],
      ['B', 0, 1, 0, 0, 0],
      ['C', 0, 0, 1, 0, 0],
      ['D', 0, 0, 0, 1, 0],
      ['E', 0, 0, 0, 0, 1],
      ['F', 0, 1, 1, 1, 1],
      ['G', 0, 0, 1, 1, 1],
      ['H', 0, 0, 0, 1, 1],
      ['I', 1, 1, 1, 1, 1],
      ['J', 0, 0, 0, 0, 0],
      ['K', 1, 0, 0, 0, 1],
      ['L', 0, 1, 0, 0, 1],
      ['M', 0, 0, 1, 0, 1],
    ];
    for (const [name, critical, high, medium, low, unknown] of rows) {
      trigger.bufferSecurityDigestEntry('cyc', name, {
        containerName: name,
        summary: { critical, high, medium, low, unknown },
      });
    }
    await trigger.flushDigestBuffer({
      eventKind: 'security-alert-digest',
      cycleId: 'cyc',
      cyclePayload: { cycleId: 'cyc', scannedCount: 20 },
    });
    expect(send.mock.calls[0][1]).toMatchObject({ body: 'C3 H3 M3 L2 U1 A13' });
    expect(trigger.log.info).toHaveBeenCalledWith(
      'Security digest flush for cycle cyc: sending 13 finding(s)',
    );
  });
});

describe('lifecycle dispatch debug lines', () => {
  const lifecycle = { allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true };

  test('a notification-only dispatch is refused for an action trigger', async () => {
    const trigger = createTrigger('command');
    await expect(
      trigger.dispatchContainerForEvent('update-failed', createContainer('c1'), {
        notificationTriggersOnly: true,
      }),
    ).resolves.toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Skipping update-failed dispatch for action trigger (notification rules only)',
    );
  });

  test('a missing container is logged', async () => {
    const trigger = createTrigger('slack');
    await expect(
      trigger.dispatchContainerForEvent('update-failed', undefined, lifecycle),
    ).resolves.toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'No container found for update-failed event => ignore',
    );
  });

  test('an unmet threshold is logged', async () => {
    const trigger = createTrigger('slack', 'simple', { threshold: 'major-only' });
    await expect(
      trigger.dispatchContainerForEvent('update-failed', createContainer('c1'), lifecycle),
    ).resolves.toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Threshold not reached for update-failed event => ignore',
    );
  });

  test('a failed trigger-condition check is logged with its reason', async () => {
    const trigger = createTrigger('slack');
    trigger.agent = 'edge';
    await expect(
      trigger.dispatchContainerForEvent('update-failed', createContainer('c1'), lifecycle),
    ).resolves.toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Trigger conditions not met for update-failed event => ignore (agent mismatch expected=edge actual=<none>)',
    );
  });
});

describe('maturity-cleared handling', () => {
  test('skipping because update-available already went out is logged', async () => {
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    trigger.recordNotifiedForResult(container, 'update-available');
    await trigger.handleMaturityGateClearedEvent({ container });
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Skipping maturity-cleared notification for test_app-c1 (already notified for update-available)',
    );
  });

  test('a dispatch that throws still releases the reservation it took', async () => {
    const trigger = createTrigger('slack');
    vi.spyOn(trigger, 'dispatchContainerForEvent').mockRejectedValue(new Error('boom'));
    await expect(
      trigger.handleMaturityGateClearedEvent({ container: createContainer('c1') }),
    ).rejects.toThrow('boom');
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
  });
});

describe('update-applied payload shapes', () => {
  test('a primitive payload is tolerated', async () => {
    const trigger = createTrigger('slack');
    await expect(trigger.handleContainerUpdateApplied(5 as any)).resolves.toBeUndefined();
  });

  test('the payload container wins over a store container with the same name', async () => {
    const trigger = createTrigger('slack');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('store-id', { name: 'web', watcher: 'w1' }),
    ]);
    trigger.notificationResults.set('payload-id', 'result');
    trigger.notificationResults.set('store-id', 'other');
    trigger.dismiss = vi.fn().mockResolvedValue(undefined);
    await trigger.handleContainerUpdateApplied({
      containerName: 'w1_web',
      container: { id: 'payload-id', name: 'web', watcher: 'w1' },
    });
    expect(trigger.dismiss).toHaveBeenCalledWith('payload-id', 'result');
    expect(trigger.notificationResults.has('store-id')).toBe(true);
  });
});

describe('batch retry buffer', () => {
  test('a stale buffer entry is not deleted after an earlier entry took over its key', () => {
    const trigger = createTrigger('slack', 'batch');
    trigger.batchRetryBuffer.set('x1', createContainer('k2'));
    trigger.batchRetryBuffer.set('k2', createContainer('d'));
    const result = trigger.getBatchRetryContainers([
      report(createContainer('k2')),
      report(createContainer('d', { updateAvailable: false })),
    ]);
    expect(result.map((c: any) => c.id)).toEqual(['k2']);
    expect([...trigger.batchRetryBuffer.keys()]).toEqual(['k2']);
  });
});

describe('admission and batch logging', () => {
  test('an admission refusal on the simple path is audited as admission-blocked', () => {
    const trigger = createTrigger('slack');
    trigger.handleUpdateAvailableSimpleTriggerError(
      new UpdateRequestError(409, 'busy'),
      createContainer('c1'),
      makeLog(),
    );
    expect(auditStore.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-update-blocked',
        details: 'admission-blocked: busy',
      }),
    );
    expect([...trigger.autoUpdateBlockedTracker.seenKeys]).toEqual(['c1|admission-blocked']);
  });

  test('a batch run announces itself', async () => {
    const trigger = createTrigger('slack', 'batch');
    vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReports([report(createContainer('c1'))]);
    expect(trigger.log.debug).toHaveBeenCalledWith('Run batch');
  });

  test('init announces the digest schedule', async () => {
    const trigger = createTrigger('slack', 'digest');
    await trigger.init();
    expect(trigger.log.info).toHaveBeenCalledWith('Digest scheduled (0 8 * * *)');
    await trigger.deregisterComponent();
  });

  test('a window opening announces the flush it triggers', async () => {
    const trigger = createTrigger('command', 'digest');
    vi.spyOn(trigger, 'flushDigestBuffer').mockResolvedValue(undefined);
    trigger.maintenanceWindowDeferredDigestWatchers.add('docker.test');
    await trigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.test' });
    expect(trigger.log.info).toHaveBeenCalledWith(
      'Maintenance window opened on docker.test - flushing the digest updates it deferred',
    );
  });
});

describe('digest handling for action triggers', () => {
  test('a group-capped container is logged by name and not buffered', async () => {
    const trigger = createTrigger('command', 'digest');
    trigger.isAutomaticActionDispatchBlockedFor = () => true;
    await trigger.handleContainerReportDigest(report(createContainer('c1')));
    expect(trigger.digestBuffer.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Group policy update mode does not allow automatic digest actions for c1 => ignore',
    );
  });

  test('a manual global mode preserves the buffer at flush time', async () => {
    const trigger = createTrigger('command', 'digest');
    await trigger.handleContainerReportDigest(report(createContainer('c1')));
    expect(trigger.digestBuffer.size).toBe(1);
    mockGetUpdateMode.mockReturnValue('manual');
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(send).not.toHaveBeenCalled();
    expect(trigger.digestBuffer.size).toBe(1);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Global update mode does not allow automatic digest action flushes => preserve buffer',
    );
  });

  test('a command trigger re-checks its include and exclude lists at flush time', async () => {
    const trigger = createTrigger('command', 'digest');
    await trigger.handleContainerReportDigest(report(createContainer('c1')));
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(send).toHaveBeenCalledTimes(1);
    expect(trigger.log.info).toHaveBeenCalledWith('Digest flush: sending 1 update(s)');

    const excluded = createTrigger('command', 'digest');
    await excluded.handleContainerReportDigest(report(createContainer('c2')));
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('c2', { actionTriggerExclude: excluded.getId() }),
    ]);
    const excludedSend = vi.spyOn(excluded, 'triggerBatch').mockResolvedValue(undefined);
    await excluded.flushDigestBuffer();
    expect(excludedSend).not.toHaveBeenCalled();
    expect(excluded.digestBuffer.size).toBe(0);
  });
});

describe('startup warnings list every matching container', () => {
  test('the include-gap warning joins names with a comma and a space', () => {
    const trigger = createTrigger('command', 'simple', { auto: 'oninclude' });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('c1', { actionTriggerInclude: trigger.getId() }),
      createContainer('c3', { actionTriggerInclude: trigger.getId() }),
    ]);
    trigger.warnOnincludeMigrationGap();
    expect(trigger.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('have no matching dd.action.auto label: test_app-c1, test_app-c3. '),
    );
  });

  test('the inert-label warning joins names with a comma and a space', () => {
    const trigger = createTrigger('command', 'simple', { auto: false });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('c1', { actionTriggerAuto: trigger.getId() }),
      createContainer('c3', { actionTriggerAuto: trigger.getId() }),
    ]);
    trigger.warnInertAutoLabel();
    expect(trigger.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('manual: test_app-c1, test_app-c3.'),
    );
  });
});

describe('group-held containers in an accepted update batch', () => {
  test('a group-held container never reaches the maintenance-window deferral pass', async () => {
    const trigger = createTrigger('docker');
    const held = createContainer('held');
    const free = createContainer('free');
    trigger.isAutomaticActionDispatchBlockedFor = (container: any) => container.id === 'held';
    const collect = vi
      .spyOn(trigger, 'collectMaintenanceWindowDeferredIds')
      .mockImplementation(() => {
        throw new Error('stop');
      });
    await expect(trigger.runAcceptedUpdateBatch([held, free])).rejects.toThrow('stop');
    expect(collect).toHaveBeenCalledWith([free], [held]);
  });
});
