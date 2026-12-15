import cron from 'node-cron';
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
const mockGetTriggerCounter = vi.hoisted(() =>
  vi.fn((): { inc: () => void } | undefined => undefined),
);
const mockGetCrossHostOrderingEnabled = vi.hoisted(() => vi.fn(() => false));
const mockDeferredInc = vi.hoisted(() => vi.fn());
const mockDeferredLabels = vi.hoisted(() => vi.fn());

vi.mock('node-cron');
vi.mock('../../log');
vi.mock('../../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../configuration/index.js')>()),
  getCrossHostOrderingEnabled: () => mockGetCrossHostOrderingEnabled(),
}));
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
  getTriggerCounter: (...args: any[]) => mockGetTriggerCounter(...(args as [])),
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
  mockGetTriggerCounter.mockReturnValue({ inc: vi.fn() });
  mockGetCrossHostOrderingEnabled.mockReturnValue(false);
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

describe('recently-applied keys for an update-applied event', () => {
  test('a container with no watcher is filed under its id only, with no name key', async () => {
    const trigger = createTrigger('slack');
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'solo',
      container: { id: 'c1', name: 'solo' },
    });
    expect([...trigger.recentlyAppliedContainerKeys.keys()]).toEqual(['c1']);
  });

  test('an event for a container the store does not know still files the reported name', async () => {
    const trigger = createTrigger('slack');
    await expect(
      trigger.handleContainerUpdateAppliedEvent({ containerName: 'ghost' }),
    ).resolves.toBeUndefined();
    expect([...trigger.recentlyAppliedContainerKeys.keys()]).toEqual(['ghost']);
  });
});

describe('update-applied digest eviction', () => {
  test('a name that is already the notification key is only deleted from the digest store once', async () => {
    const trigger = createTrigger('slack');
    const deleteSpy = vi.spyOn(trigger.digestBufferStore, 'delete');
    await trigger.handleContainerUpdateAppliedEvent({ containerName: 'ghost' });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith('ghost');
  });
});

describe('maturity-cleared without a container snapshot', () => {
  test('dispatches with no reservation token', async () => {
    const trigger = createTrigger('slack');
    const dispatch = vi.spyOn(trigger, 'dispatchContainerForEvent').mockResolvedValue(false);
    await trigger.handleMaturityGateClearedEvent({ container: undefined });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][1]).toBeUndefined();
    expect(dispatch.mock.calls[0][3]).toBeUndefined();
  });
});

describe('seeding the recently-applied set when the id key is the name key', () => {
  test('files the key once and does not refresh its timestamp', () => {
    const trigger = createTrigger('slack');
    vi.mocked(updateOperationStore.listRecentSucceededOperations).mockReturnValue([
      { container: { name: 'n', watcher: 'w' }, containerName: 'n' },
    ] as any);
    vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(2000);
    trigger.seedRecentApplicationSuppressionFromStore();
    expect([...trigger.recentlyAppliedContainerKeys.entries()]).toEqual([['w_n', 1000]]);
  });
});

describe('strict agent matching', () => {
  test('a strict trigger with no agent accepts a container that has no agent', () => {
    const trigger = createTrigger('slack');
    trigger.strictAgentMatch = true;
    trigger.agent = undefined;
    expect(trigger.getMustTriggerDecision(createContainer('c1'))).toEqual({ allowed: true });
  });
});

describe('batch retry buffer upkeep', () => {
  test('a suppressed retry leaves a newer buffer entry for the same key alone', () => {
    const trigger = createTrigger('slack', 'batch');
    const stale = createContainer('c1');
    const replacement = createContainer('c1', { name: 'replacement' });
    trigger.batchRetryBuffer.set('c1', stale);
    const originalGet = trigger.batchRetryBuffer.get.bind(trigger.batchRetryBuffer);
    trigger.batchRetryBuffer.get = vi.fn((key: string) =>
      key === 'c1' ? replacement : originalGet(key),
    );
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([stale]);
    trigger.recentlyAppliedContainerKeys.set('c1', Date.now());
    expect(trigger.getBatchRetryContainers([])).toEqual([stale]);
    expect(trigger.batchRetryBuffer.size).toBe(1);
  });

  test('a retry that is still eligible is refreshed in place without a delete', () => {
    const trigger = createTrigger('slack', 'batch');
    trigger.batchRetryBuffer.set('c1', createContainer('c1'));
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    const deleteSpy = vi.spyOn(trigger.batchRetryBufferStore, 'delete');
    expect(trigger.getBatchRetryContainers([]).map((c: any) => c.id)).toEqual(['c1']);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  test('a successful send with an empty retry buffer does not touch the retry store', async () => {
    const trigger = createTrigger('slack', 'batch');
    vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const deleteSpy = vi.spyOn(trigger.batchRetryBufferStore, 'delete');
    await trigger.handleContainerReports([{ changed: true, container: createContainer('c1') }]);
    expect(deleteSpy).not.toHaveBeenCalled();
  });
});

describe('trigger counter before metrics are initialised', () => {
  test('incrementing without a counter does not throw', () => {
    const trigger = createTrigger('slack');
    mockGetTriggerCounter.mockReturnValue(undefined);
    expect(() => trigger.incrementTriggerCounter('success')).not.toThrow();
  });
});

describe('update digest flush and maintenance window bookkeeping', () => {
  test('a notification digest entry is not re-checked against mustTrigger at flush', async () => {
    const trigger = createTrigger('slack', 'digest');
    trigger.agent = 'edge';
    trigger.digestBufferStore.set('c1', createContainer('c1'));
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('a deferred container with no watcher registers no watcher to re-flush', () => {
    const trigger = createTrigger('slack', 'digest');
    trigger.recordDigestMaintenanceWindowDeferrals(
      [{ name: 'x' } as any],
      new Set(['undefined_x']),
    );
    expect(trigger.maintenanceWindowDeferredDigestWatchers.size).toBe(0);
  });

  test('a cross-host dependency on a group-held upstream defers the dependent when ordering is on', () => {
    mockGetCrossHostOrderingEnabled.mockReturnValue(true);
    const trigger = createTrigger('docker');
    const held = createContainer('db', {
      name: 'db',
      agent: 'edge-b',
      groupPolicy: {
        id: 'p1',
        group: 'payments',
        revision: 1,
        updatePolicy: {},
        actions: { updateMode: 'manual' },
      },
    });
    const api = createContainer('api', {
      name: 'api',
      agent: 'edge-a',
      dependsOn: ['edge-b:db'],
      dependsOnSource: 'label',
    });
    const deferred = trigger.collectMaintenanceWindowDeferredIds([api], [held]);
    expect([...deferred]).toEqual(['api']);
  });
});

describe('maintenance window cascade over degenerate ids', () => {
  const upstream = createContainer('db', { name: 'db' });

  test.each([
    ['an empty id', ''],
    ['a missing id', undefined],
  ])('a deferred container with %s does not hide a dependent with the same id', (_label, id) => {
    const trigger = createTrigger('docker');
    const direct = createContainer('x', { id, name: 'x' });
    const dependent = createContainer('api', {
      id,
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    });
    trigger.deferAutoUpdateForMaintenanceWindow = (c: any) => c.name === 'db' || c.name === 'x';
    const deferred = trigger.collectMaintenanceWindowDeferredIds([direct, upstream, dependent]);
    expect([...deferred].sort()).toEqual(['db', 'test_api', 'test_x']);
  });
});

describe('security digest severity buckets', () => {
  test('a critical row that also has medium or low findings is counted as critical only', async () => {
    const trigger = createTrigger('slack', 'simple', {
      securitymode: 'digest',
      securitydigestbody: 'C${scan.criticalCount} M${scan.mediumCount} L${scan.lowCount}',
    });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    trigger.bufferSecurityDigestEntry('cyc', 'N', {
      containerName: 'N',
      summary: { critical: 1, high: 0, medium: 1, low: 0, unknown: 0 },
    });
    trigger.bufferSecurityDigestEntry('cyc', 'O', {
      containerName: 'O',
      summary: { critical: 1, high: 0, medium: 0, low: 1, unknown: 0 },
    });
    await trigger.flushDigestBuffer({
      eventKind: 'security-alert-digest',
      cycleId: 'cyc',
      cyclePayload: { cycleId: 'cyc', scannedCount: 2 },
    });
    expect(send.mock.calls[0][1]).toMatchObject({ body: 'C2 M0 L0' });
  });
});

describe('init and configuration details', () => {
  test('the digest cron callback flushes the update digest explicitly', async () => {
    const trigger = createTrigger('slack', 'digest');
    await trigger.init();
    const callback = vi.mocked(cron.schedule).mock.calls[0][1] as () => void;
    const flushSpy = vi.spyOn(trigger, 'flushDigestBuffer').mockResolvedValue(undefined);
    callback();
    expect(flushSpy).toHaveBeenCalledWith({ eventKind: 'update-available-digest' });
  });

  test('the autoheal gave-up handler registers with this trigger id and order', async () => {
    const trigger = createTrigger('slack', 'simple');
    await trigger.init();
    expect(event.registerAutohealGaveUp).toHaveBeenCalledWith(expect.any(Function), {
      id: trigger.getId(),
      order: 100,
    });
  });

  test('an empty configuration gets the documented defaults', () => {
    const configuration = createTrigger('slack').validateConfiguration({});
    expect(configuration).toMatchObject({
      threshold: 'all',
      mode: 'simple',
      once: true,
      batchtitle: '${containers.length} updates available',
      resolvenotifications: false,
      securitymode: 'simple',
    });
  });

  test.each([
    ['autoheal-gave-up', { kind: 'autoheal-gave-up', attempts: 3, lastStatus: 'unhealthy' }],
    [
      'container-rolled-back',
      {
        kind: 'container-rolled-back',
        failed: false,
        trigger: 'health-window',
        reason: 'the health check reported unhealthy',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
      },
    ],
  ])('the %s preview carries its sample event', (ruleId, sample) => {
    const trigger = createTrigger('slack');
    expect(trigger.buildNotificationPreviewContainer(ruleId).notificationEvent).toStrictEqual(
      sample,
    );
  });
});

describe('event batch flush without a notification group', () => {
  test('does not read the container store to re-check group eligibility', async () => {
    vi.useFakeTimers();
    try {
      const batch = createTrigger('slack', 'batch');
      const sendBatch = vi.spyOn(batch, 'triggerBatch').mockResolvedValue(undefined);
      await batch.dispatchContainerForEvent('update-failed', createContainer('c1'), {});
      vi.mocked(storeContainer.getContainersRaw).mockClear();
      vi.mocked(storeContainer.cloneContainer).mockClear();
      await vi.advanceTimersByTimeAsync(250);
      expect(sendBatch).toHaveBeenCalledTimes(1);
      expect(storeContainer.getContainersRaw).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
